/**
 * Outbound FIFO Queue Engine
 *
 * Implements FE-006:
 * - Single-lane in-memory FIFO queue (Head-of-Line blocking).
 * - Shared atomic settlement (settleHeadSuccess) for both WebSocket ACKs and REST recovery.
 * - QUEUE-014 REST recovery queue reconciliation (reconcileSettledMessages).
 * - Multi-field ownership validation (id, senderId, receiverId).
 * - Bounded error classification taxonomy.
 * - Account-switch isolation.
 */

export const ACK_TIMEOUT_MS = 10000;
export const RATE_LIMIT_PAUSE_MS = 5000;
export const DEPENDENCY_RETRY_DELAY_MS = 2000;
export const MAX_DEPENDENCY_RETRIES = 3;

export const NON_RETRYABLE_ERRORS = new Set([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'IDEMPOTENCY_CONFLICT',
  'FORBIDDEN',
  'UNAUTHORIZED',
]);

/**
 * Creates an instance of the outbound FIFO queue engine.
 *
 * @param {Object} options
 * @param {() => string|null} options.getCurrentUserId - Returns currently authenticated user ID
 * @param {() => boolean} options.isSocketOpen - Returns whether WebSocket is currently OPEN
 * @param {(frame: Object) => void} options.sendFrame - Sends serialized JSON frame over socket
 * @param {(isPaused: boolean) => void} [options.onQueuePauseChange] - Notifies when queue pause state toggles
 * @param {() => number} [options.getSessionGen] - Returns current session generation counter
 * @param {() => number} [options.getConnectionGen] - Returns current connection generation counter
 * @returns {Object} Queue Engine Controller
 */
export function createFifoQueueEngine({
  getCurrentUserId,
  isSocketOpen,
  sendFrame,
  onQueuePauseChange,
  getSessionGen = () => 0,
  getConnectionGen = () => 0,
}) {
  const outboundQueue = [];
  const pendingRequests = new Map();
  let isQueuePaused = false;
  let isProcessingQueue = false;
  let isReconciling = false;

  let pauseTimerId = null;

  function clearPauseTimer() {
    if (pauseTimerId) {
      clearTimeout(pauseTimerId);
      pauseTimerId = null;
    }
  }

  function setPaused(paused) {
    isQueuePaused = paused;
    onQueuePauseChange?.(paused);
  }

  /**
   * Shared atomic settlement helper for queue head.
   * Guarantees exactly-once settlement across both WebSocket ACKs and REST recovery.
   *
   * @param {Object} head - Logical queue item expected at queue head
   * @param {Object|null} attempt - Active attempt associated with head
   * @param {Object} payload - Settlement result payload
   * @returns {boolean} True if successfully settled, false if discarded by guards
   */
  function settleHeadSuccess(head, attempt, payload) {
    // Identity guards
    if (outboundQueue[0] !== head) return false;
    if (head.isSettled) return false;
    if (attempt && head.activeAttempt !== attempt) return false;

    head.isSettled = true;

    // 1. Invalidate active attempt & timeout
    if (attempt) {
      attempt.isSettled = true;
      if (attempt.timeoutId) {
        clearTimeout(attempt.timeoutId);
        attempt.timeoutId = null;
      }
      pendingRequests.delete(attempt.requestId);
    }
    head.activeAttempt = null;

    head.onStatusChange?.('sent', null);

    // 2. Resolve associated promise exactly once
    head.resolve(payload);

    // 3. Dequeue settled entry
    outboundQueue.shift();

    // 4. Clear queue pause state and unpause next head
    const nextHead = outboundQueue[0];
    if (nextHead) {
      nextHead.isPaused = false;
    }
    setPaused(false);

    // 5. Continue processing queue
    processQueue();
    return true;
  }

  /**
   * Head-of-Line FIFO Queue Processor.
   * Only transmits the head item when unpaused and socket is open.
   */
  function processQueue() {
    if (isProcessingQueue) return;
    if (outboundQueue.length === 0) return;

    const head = outboundQueue[0];
    if (!head) return;

    if (isQueuePaused || isReconciling || head.isPaused || head.activeAttempt) {
      return;
    }

    if (!isSocketOpen()) {
      return;
    }

    isProcessingQueue = true;

    try {
      const socketSessionGen = getSessionGen();
      const socketConnGen = getConnectionGen();

      head.transmissionAttemptCount = (head.transmissionAttemptCount || 0) + 1;
      const attemptId = crypto.randomUUID(); // Strict RFC-4122 UUID required by backend schema

      const attempt = {
        requestId: attemptId,
        sessionGen: socketSessionGen,
        connectionGen: socketConnGen,
        isTimedOut: false,
        isSettled: false,
        timeoutId: null,
        messageId: head.messageId,
      };

      head.activeAttempt = attempt;

      // 10s ACK timeout
      attempt.timeoutId = setTimeout(() => {
        // Invalidation guards: neutralized if settled or superseded
        if (attempt.isSettled) return;
        if (pendingRequests.get(attemptId) !== attempt) return;
        const currentHead = outboundQueue[0];
        if (!currentHead || currentHead.activeAttempt !== attempt) return;

        attempt.isTimedOut = true;
        currentHead.isPaused = true;
        setPaused(true);
        currentHead.onStatusChange?.('interrupted', {
          code: 'TIMEOUT',
          message: 'Message acknowledgment timed out after 10000ms',
        });
      }, ACK_TIMEOUT_MS);

      pendingRequests.set(attemptId, attempt);

      const frame = {
        type: head.type || 'send_message',
        requestId: attemptId,
        payload: head.payload,
      };

      sendFrame(frame);
    } catch (err) {
      if (head.activeAttempt) {
        if (head.activeAttempt.timeoutId) {
          clearTimeout(head.activeAttempt.timeoutId);
        }
        pendingRequests.delete(head.activeAttempt.requestId);
        head.activeAttempt = null;
      }
      head.isPaused = true;
      setPaused(true);
      head.onStatusChange?.('interrupted', {
        code: 'DISCONNECTED',
        message: 'Failed to write frame to WebSocket',
      });
    } finally {
      isProcessingQueue = false;
    }
  }

  /**
   * Handles inbound 'ack' frame.
   *
   * @param {string} requestId
   * @param {Object} payload
   */
  function handleAck(requestId, payload) {
    if (!requestId) return;
    const attempt = pendingRequests.get(requestId);
    if (!attempt || attempt.isSettled) return;

    if (attempt.sessionGen !== getSessionGen()) {
      return;
    }

    const head = outboundQueue[0];
    if (head && head.messageId === attempt.messageId) {
      settleHeadSuccess(head, attempt, payload);
    }
  }

  /**
   * Handles inbound 'error' frame with taxonomy classification.
   *
   * @param {string} requestId
   * @param {Object} payload
   */
  function handleError(requestId, payload) {
    if (!requestId) return;
    const attempt = pendingRequests.get(requestId);
    if (!attempt || attempt.isSettled) return;

    if (attempt.sessionGen !== getSessionGen()) {
      return;
    }

    const head = outboundQueue[0];
    if (!head || head.messageId !== attempt.messageId) {
      return;
    }

    const code = payload?.code || 'UNKNOWN_ERROR';
    head.lastError = payload;

    // 1. Non-retryable definitive errors: reject and dequeue
    if (NON_RETRYABLE_ERRORS.has(code)) {
      if (attempt.timeoutId) {
        clearTimeout(attempt.timeoutId);
      }
      pendingRequests.delete(requestId);
      head.activeAttempt = null;
      isReconciling = false;
      head.reject(payload);
      head.onStatusChange?.('failed', payload);

      outboundQueue.shift();
      const nextHead = outboundQueue[0];
      if (nextHead) nextHead.isPaused = false;
      setPaused(false);
      processQueue();
    }
    // 2. Rate limited: 5s pause with auto-retry
    else if (code === 'RATE_LIMITED') {
      if (attempt.timeoutId) {
        clearTimeout(attempt.timeoutId);
      }
      pendingRequests.delete(requestId);
      head.activeAttempt = null;
      head.isPaused = true;
      setPaused(true);
      head.onStatusChange?.('interrupted', payload);

      clearPauseTimer();
      pauseTimerId = setTimeout(() => {
        pauseTimerId = null;
        head.isPaused = false;
        setPaused(false);
        processQueue();
      }, RATE_LIMIT_PAUSE_MS);
    }
    // 3. Dependency unavailable: 2s retry bounded to 3 attempts
    else if (code === 'DEPENDENCY_UNAVAILABLE') {
      if (attempt.timeoutId) {
        clearTimeout(attempt.timeoutId);
      }
      pendingRequests.delete(requestId);
      head.activeAttempt = null;
      head.dependencyRetryCount = (head.dependencyRetryCount || 0) + 1;

      if (head.dependencyRetryCount <= MAX_DEPENDENCY_RETRIES) {
        head.isPaused = true;
        setPaused(true);
        head.onStatusChange?.('interrupted', {
          ...payload,
          message: `Database busy, retrying (${head.dependencyRetryCount}/${MAX_DEPENDENCY_RETRIES})...`,
        });

        clearPauseTimer();
        pauseTimerId = setTimeout(() => {
          pauseTimerId = null;
          head.isPaused = false;
          setPaused(false);
          processQueue();
        }, DEPENDENCY_RETRY_DELAY_MS);
      } else {
        head.isPaused = true;
        setPaused(true);
        head.onStatusChange?.('interrupted', {
          ...payload,
          message: 'Service unavailable after 3 attempts. Manual retry required.',
        });
      }
    }
    // 4. Ambiguous / Internal Error: pause queue safely
    else {
      if (attempt.timeoutId) {
        clearTimeout(attempt.timeoutId);
      }
      pendingRequests.delete(requestId);
      head.activeAttempt = null;
      head.isPaused = true;
      setPaused(true);
      head.onStatusChange?.('interrupted', payload);
    }
  }

  /**
   * QUEUE-014: REST Recovery Queue Reconciliation.
   * Reconciles queue head against confirmed persisted messages from REST history.
   * Supports both direct and group messages.
   *
   * @param {Array<{ id: string, senderId: string, receiverId?: string, recipientId?: string, groupId?: string }>} confirmedMessages
   * @returns {number} 1 if queue head was settled; 0 otherwise.
   */
  function reconcileSettledMessages(confirmedMessages) {
    if (!Array.isArray(confirmedMessages) || confirmedMessages.length === 0) return 0;
    if (outboundQueue.length === 0) return 0;

    const head = outboundQueue[0];
    if (!head || head.isSettled) return 0;

    const currentUserId = getCurrentUserId();

    const isTargetMatch =
      head.type === 'send_group_message'
        ? (m) => m && m.groupId === head.payload?.groupId
        : (m) => m && (m.receiverId || m.recipientId) === head.payload?.to;

    // Single-head model: under strict HoL blocking, ONLY head could have been transmitted
    const matched = confirmedMessages.find((m) =>
      m &&
      m.id === head.messageId &&                                  // Stable logical messageId match
      m.senderId === currentUserId &&                             // Must be outgoing message from auth user
      isTargetMatch(m)                                            // Target must match intended target
    );

    if (!matched) return 0;

    // Atomically settle head using identical shared semantics
    settleHeadSuccess(head, head.activeAttempt, {
      event: head.type || 'send_message',
      status: 'accepted',
      messageId: head.messageId,
    });

    return 1;
  }

  /**
   * Returns a lightweight snapshot of the current queue head if it exists.
   *
   * @returns {{ messageId: string, type: string, payload: Object, isPaused: boolean, isSettled: boolean }|null}
   */
  function getPendingHead() {
    const head = outboundQueue[0];
    if (!head || head.isSettled) return null;
    return {
      messageId: head.messageId,
      type: head.type || 'send_message',
      payload: head.payload,
      isPaused: Boolean(head.isPaused),
      isSettled: Boolean(head.isSettled),
    };
  }

  /**
   * Enqueues an outgoing direct message into the FIFO queue.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.to - Recipient user UUID
   * @param {string} params.content - Message text
   * @param {Function} [params.onStatusChange] - Status transition callback
   * @returns {Promise<{ event: string, status: string, messageId: string }>}
   */
  function enqueue({ id, to, content, onStatusChange }) {
    if (!getCurrentUserId()) {
      return Promise.reject({
        code: 'NOT_CONNECTED',
        message: 'No authenticated user session',
      });
    }

    return new Promise((resolve, reject) => {
      const queueItem = {
        messageId: id,
        type: 'send_message',
        payload: { id, to, content },
        resolve,
        reject,
        isPaused: false,
        isSettled: false,
        activeAttempt: null,
        transmissionAttemptCount: 0,
        dependencyRetryCount: 0,
        lastError: null,
        onStatusChange: typeof onStatusChange === 'function' ? onStatusChange : null,
      };

      outboundQueue.push(queueItem);
      processQueue();
    });
  }

  /**
   * Enqueues an outgoing group message into the FIFO queue.
   *
   * @param {Object} params
   * @param {string} params.id - Client-generated message UUID
   * @param {string} params.groupId - Group UUID
   * @param {string} params.content - Message text
   * @param {Function} [params.onStatusChange] - Status transition callback
   * @returns {Promise<{ event: string, status: string, messageId: string }>}
   */
  function enqueueGroupMessage({ id, groupId, content, onStatusChange }) {
    if (!getCurrentUserId()) {
      return Promise.reject({
        code: 'NOT_CONNECTED',
        message: 'No authenticated user session',
      });
    }

    return new Promise((resolve, reject) => {
      const queueItem = {
        messageId: id,
        type: 'send_group_message',
        payload: { id, groupId, content },
        resolve,
        reject,
        isPaused: false,
        isSettled: false,
        activeAttempt: null,
        transmissionAttemptCount: 0,
        dependencyRetryCount: 0,
        lastError: null,
        onStatusChange: typeof onStatusChange === 'function' ? onStatusChange : null,
      };

      outboundQueue.push(queueItem);
      processQueue();
    });
  }

  /**
   * Manually retries the paused queue head.
   *
   * @param {string} [messageId]
   * @returns {boolean}
   */
  function retryHead(messageId) {
    if (isReconciling) {
      return false;
    }

    const head = outboundQueue[0];
    if (!head || !head.isPaused) return false;
    if (messageId && head.messageId !== messageId) return false;

    if (head.lastError && NON_RETRYABLE_ERRORS.has(head.lastError.code) && head.lastError.code !== 'NOT_FOUND') {
      return false;
    }

    if (head.activeAttempt) {
      head.activeAttempt.isSettled = true;
      if (head.activeAttempt.timeoutId) {
        clearTimeout(head.activeAttempt.timeoutId);
      }
      pendingRequests.delete(head.activeAttempt.requestId);
      head.activeAttempt = null;
    }

    head.dependencyRetryCount = 0;
    head.isPaused = false;
    setPaused(false);
    head.onStatusChange?.('sending', null);
    processQueue();
    return true;
  }

  /**
   * Manually discards the paused or unresolved queue head.
   *
   * @param {string} [messageId]
   * @returns {boolean}
   */
  function discardHead(messageId) {
    const head = outboundQueue[0];
    if (!head) return false;
    if (messageId && head.messageId !== messageId) return false;

    if (head.activeAttempt) {
      head.activeAttempt.isSettled = true;
      if (head.activeAttempt.timeoutId) {
        clearTimeout(head.activeAttempt.timeoutId);
      }
      pendingRequests.delete(head.activeAttempt.requestId);
      head.activeAttempt = null;
    }

    outboundQueue.shift();
    head.reject({ code: 'CANCELED', message: 'Message discarded by user' });

    const nextHead = outboundQueue[0];
    if (nextHead) {
      nextHead.isPaused = false;
    }
    setPaused(false);
    processQueue();
    return true;
  }

  /**
   * Marks the current queue head as interrupted with a specific code and message.
   *
   * @param {string} code
   * @param {string} [message]
   * @returns {boolean}
   */
  function markHeadInterrupted(code, message) {
    const head = outboundQueue[0];
    if (!head || head.isSettled) return false;

    if (head.activeAttempt) {
      head.activeAttempt.isSettled = true;
      if (head.activeAttempt.timeoutId) {
        clearTimeout(head.activeAttempt.timeoutId);
      }
      pendingRequests.delete(head.activeAttempt.requestId);
      head.activeAttempt = null;
    }

    head.isPaused = true;
    setPaused(true);
    const err = { code, message: message || 'Message delivery interrupted.' };
    head.lastError = err;
    head.onStatusChange?.('interrupted', err);
    return true;
  }

  /**
   * Handles socket disconnect: pauses active attempt.
   */
  function handleDisconnect() {
    clearPauseTimer();
    isReconciling = false;
    const head = outboundQueue[0];
    if (head && head.activeAttempt) {
      if (head.activeAttempt.timeoutId) {
        clearTimeout(head.activeAttempt.timeoutId);
      }
      pendingRequests.delete(head.activeAttempt.requestId);
      head.activeAttempt = null;
      head.isPaused = true;
      setPaused(true);
      head.onStatusChange?.('interrupted', { code: 'DISCONNECTED', message: 'Connection lost' });
    }
  }

  /**
   * Handles socket connect/reconnect: resumes queue processing.
   */
  function handleConnect() {
    processQueue();
  }

  /**
   * Handles account switch: purges previous account's queue and correlations.
   *
   * @param {string|null} newUserId
   */
  function handleAccountSwitch(newUserId) {
    clearPauseTimer();
    isReconciling = false;

    for (const item of outboundQueue) {
      if (item.activeAttempt) {
        item.activeAttempt.isSettled = true;
        if (item.activeAttempt.timeoutId) {
          clearTimeout(item.activeAttempt.timeoutId);
        }
      }
      item.reject({ code: 'DISCONNECTED', message: 'Account switched' });
    }

    outboundQueue.length = 0;
    pendingRequests.clear();
    setPaused(false);
  }

  return {
    outboundQueue,
    pendingRequests,
    getIsQueuePaused: () => isQueuePaused,
    getIsReconciling: () => isReconciling,
    setIsReconciling: (val) => {
      isReconciling = Boolean(val);
    },
    markHeadInterrupted,
    getPendingHead,
    enqueue,
    enqueueGroupMessage,
    processQueue,
    settleHeadSuccess,
    reconcileSettledMessages,
    handleAck,
    handleError,
    retryHead,
    discardHead,
    handleDisconnect,
    handleConnect,
    handleAccountSwitch,
  };
}
