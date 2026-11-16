import { logger } from '../../core/utils/logger.js';
import { redis as defaultRedis } from '../../config/redis.js';
import { presenceService as defaultPresenceService } from './service.js';
import { presenceRepository as defaultPresenceRepository } from './repository.js';
import {
  PRESENCE_SWEEP_INTERVAL_MS,
  PRESENCE_SWEEP_BATCH_SIZE,
  PRESENCE_MAX_BATCHES_PER_CYCLE,
  PRESENCE_CYCLE_BUDGET_MS,
} from './constants.js';

/**
 * Background service for periodic presence cleanup and offline transition broadcasting.
 * Operates as a one-time lifecycle state machine: INITIAL -> RUNNING -> STOPPING -> TERMINATED.
 */
export class PresenceSweeper {
  /**
   * @param {Object} options
   * @param {Object} [options.presenceService=defaultPresenceService]
   * @param {Object} [options.presenceRepository=defaultPresenceRepository]
   * @param {Object} options.pubsub - Pub/Sub manager instance for broadcasting offline transitions
   * @param {import('ioredis').Redis} [options.redis=defaultRedis]
   * @param {number} [options.sweepIntervalMs=PRESENCE_SWEEP_INTERVAL_MS]
   * @param {number} [options.cycleBudgetMs=PRESENCE_CYCLE_BUDGET_MS]
   * @param {number} [options.batchSize=PRESENCE_SWEEP_BATCH_SIZE]
   * @param {number} [options.maxBatchesPerCycle=PRESENCE_MAX_BATCHES_PER_CYCLE]
   */
  constructor({
    presenceService = defaultPresenceService,
    presenceRepository = defaultPresenceRepository,
    pubsub,
    redis = defaultRedis,
    sweepIntervalMs = PRESENCE_SWEEP_INTERVAL_MS,
    cycleBudgetMs = PRESENCE_CYCLE_BUDGET_MS,
    batchSize = PRESENCE_SWEEP_BATCH_SIZE,
    maxBatchesPerCycle = PRESENCE_MAX_BATCHES_PER_CYCLE,
  } = {}) {
    if (!pubsub) {
      throw new Error('PresenceSweeper requires an explicit pubsub instance');
    }

    this.presenceService = presenceService;
    this.presenceRepository = presenceRepository;
    this.pubsub = pubsub;
    this.redis = redis;
    this.sweepIntervalMs = sweepIntervalMs;
    this.cycleBudgetMs = cycleBudgetMs;
    this.batchSize = batchSize;
    this.maxBatchesPerCycle = maxBatchesPerCycle;

    this._state = 'INITIAL';
    this._timer = null;
    this._isStopping = false;
    this._isSweeping = false;
    this._activeCyclePromise = null;
    this._stopPromise = null;
  }

  /**
   * Returns current lifecycle state.
   *
   * @returns {'INITIAL'|'RUNNING'|'STOPPING'|'TERMINATED'}
   */
  getState() {
    return this._state;
  }

  /**
   * Starts periodic presence sweeping.
   * Idempotent while RUNNING; permanently rejected if STOPPING or TERMINATED.
   *
   * @returns {boolean} True if running, false if permanently terminal
   */
  start() {
    if (this._state === 'STOPPING' || this._state === 'TERMINATED') {
      logger.warn(
        { state: this._state },
        'Cannot start PresenceSweeper: sweeper is permanently terminated'
      );
      return false;
    }

    if (this._state === 'RUNNING') {
      return true;
    }

    this._state = 'RUNNING';
    this._timer = setInterval(() => {
      this.runCycle().catch((err) => {
        logger.error({ err: err.message }, 'Unhandled error in PresenceSweeper cycle');
      });
    }, this.sweepIntervalMs);

    logger.info(
      { intervalMs: this.sweepIntervalMs, budgetMs: this.cycleBudgetMs },
      'PresenceSweeper started'
    );
    return true;
  }

  /**
   * Initiates graceful shutdown and waits for in-flight Redis operations to settle.
   * Repeated calls consistently return the exact same settlement promise.
   *
   * @returns {Promise<void>}
   */
  stop() {
    if (this._stopPromise) {
      return this._stopPromise;
    }

    if (this._state === 'INITIAL') {
      this._state = 'TERMINATED';
      this._stopPromise = Promise.resolve();
      return this._stopPromise;
    }

    if (this._state === 'RUNNING') {
      this._state = 'STOPPING';
      this._isStopping = true;

      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }

      this._stopPromise = (async () => {
        if (this._activeCyclePromise) {
          try {
            await this._activeCyclePromise;
          } catch (err) {
            logger.warn({ err: err.message }, 'Error during active sweep cycle settlement on stop');
          }
        }
        this._state = 'TERMINATED';
        logger.info('PresenceSweeper stopped cleanly');
      })();

      return this._stopPromise;
    }

    // Defensive fallback if state was already TERMINATED
    this._stopPromise = Promise.resolve();
    return this._stopPromise;
  }

  /**
   * Executes a single sweep cycle. Protected by re-entrancy guard.
   *
   * @returns {Promise<void>}
   */
  async runCycle() {
    if (this._isSweeping || this._isStopping || this._state === 'TERMINATED') {
      return;
    }

    this._isSweeping = true;
    this._activeCyclePromise = (async () => {
      try {
        await this._executeCycle();
      } catch (err) {
        logger.error({ err: err.message }, 'Error in PresenceSweeper execution cycle');
      } finally {
        this._isSweeping = false;
        this._activeCyclePromise = null;
      }
    })();

    await this._activeCyclePromise;
  }

  /**
   * Internal cycle execution logic.
   *
   * @private
   * @returns {Promise<void>}
   */
  async _executeCycle() {
    const cycleStart = performance.now();

    // 1. Redis TIME authority
    let nowMs;
    try {
      const timeRes = await this.redis.time();
      nowMs = Number(timeRes[0]) * 1000 + Math.floor(Number(timeRes[1]) / 1000);
    } catch (err) {
      logger.warn({ err: err.message }, 'PresenceSweeper failed to fetch Redis time; skipping cycle');
      return;
    }

    const processedCandidates = new Set();
    let queryOffset = 0;
    let batchesProcessed = 0;

    while (batchesProcessed < this.maxBatchesPerCycle) {
      if (this._isStopping) break;
      if (performance.now() - cycleStart >= this.cycleBudgetMs) {
        logger.warn(
          { elapsedMs: performance.now() - cycleStart, budgetMs: this.cycleBudgetMs },
          'PresenceSweeper cycle budget exceeded; yielding'
        );
        break;
      }

      let batch;
      try {
        batch = await this.presenceRepository.getActiveUsers({
          client: this.redis,
          minScore: '-inf',
          maxScore: nowMs,
          offset: queryOffset,
          limit: this.batchSize,
        });
      } catch (err) {
        logger.warn(
          { err: err.message, queryOffset },
          'PresenceSweeper failed to query active_users batch; terminating cycle'
        );
        break;
      }

      if (!batch || batch.length === 0) {
        break;
      }

      for (const userId of batch) {
        if (this._isStopping) break;
        if (performance.now() - cycleStart >= this.cycleBudgetMs) break;

        // Step 1: In-Cycle Guard (handles revisits from offset drift or unmutated error candidates)
        if (processedCandidates.has(userId)) {
          queryOffset++;
          continue;
        }

        // Step 2: Record prior to invocation to handle ambiguous outcome
        processedCandidates.add(userId);

        try {
          const res = await this.presenceService.sweepUser(userId);

          if (res.status === 'SWEPT_OFFLINE') {
            // Member removed from active_users; elements shift left; queryOffset unchanged
            try {
              await this.pubsub.publishPresenceOffline({ userId });
            } catch (pubErr) {
              logger.warn(
                { err: pubErr.message, userId },
                'Failed to publish presence.offline Pub/Sub event after sweep'
              );
            }
          } else if (res.status === 'RESCHEDULED_VALID' || res.status === 'PRECONDITION_FAILED') {
            // Member score updated to > nowMs or already missing; elements shift left; queryOffset unchanged
          }
        } catch (err) {
          // Ambiguous Redis outcome:
          // Do NOT increment queryOffset here!
          // If Redis mutated, keeping queryOffset unchanged avoids skipping the shifted next candidate.
          // If Redis did NOT mutate, candidate remains at queryOffset and will be caught by Step 1 guard
          // in subsequent batch queries, which will increment queryOffset++ and skip it safely.
          logger.warn(
            { err: err.message, userId },
            'Error executing sweepUser on candidate; recorded in processedCandidates'
          );
        }
      }

      batchesProcessed++;
      await new Promise((resolve) => setImmediate(resolve));
    }

    processedCandidates.clear();
    queryOffset = 0;
  }
}

/**
 * Factory creating a PresenceSweeper instance.
 *
 * @param {Object} options
 * @returns {PresenceSweeper}
 */
export function createPresenceSweeper(options = {}) {
  return new PresenceSweeper(options);
}
