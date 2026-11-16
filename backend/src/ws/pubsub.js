import { logger } from '../core/utils/logger.js';
import { sendWsSafe } from './send.js';
import {
  pubSubEnvelopeSchema,
  messageCreatedPayloadSchema,
  groupMessageCreatedPayloadSchema,
  directTypingPubSubPayloadSchema,
  groupTypingPubSubPayloadSchema,
  membershipInvalidatedPayloadSchema,
  formatPubSubMessageCreated,
  formatPubSubGroupMessageCreated,
  formatPubSubDirectTyping,
  formatPubSubGroupTyping,
  formatPubSubMembershipInvalidated,
  formatWsReceiveMessage,
  formatWsReceiveGroupMessage,
  formatWsTyping,
  formatWsStopTyping,
  formatWsGroupTyping,
  formatWsGroupStopTyping,
  receiptPubSubPayloadSchema,
  formatPubSubDeliveredMessages,
  formatPubSubReadMessages,
  formatWsDeliveredMessages,
  formatWsReadMessages,
  presencePubSubPayloadSchema,
  formatPubSubPresenceOnline,
  formatPubSubPresenceOffline,
  formatWsOnline,
  formatWsOffline,
} from './validator.js';

export const CHANNEL_MESSAGES = 'relay:pubsub:messages';
export const CHANNEL_MEMBERSHIP = 'relay:pubsub:membership';
export const CHANNEL_PRESENCE = 'relay:pubsub:presence';

/**
 * Factory creating an isolated Pub/Sub manager for a backend instance.
 *
 * @param {Object} options
 * @param {import('ioredis').Redis} options.publisher - Redis client for publishing
 * @param {import('ioredis').Redis} options.subscriber - Dedicated Redis client for subscriptions
 * @param {Object} options.connectionManager - Local ConnectionManager instance for socket lookup
 * @param {Object} options.membershipCache - Local process-bounded MembershipCache instance
 * @returns {Object} Pub/Sub controller
 */
export function createPubSub({ publisher, subscriber, connectionManager, membershipCache }) {
  if (!membershipCache) {
    throw new Error('createPubSub requires an explicit membershipCache instance');
  }

  let isStarted = false;
  let isClosing = false;
  let isClosed = false;
  let listenersRegistered = false;
  let connectionGeneration = 0;
  let startPromise = null;
  let closePromise = null;
  let restorePromise = null;
  let cancelReadinessWait = null;

  // Track confirmed subscribed channels via explicit Redis events
  const activeSubscriptions = new Set();

  function handleIncomingMessage(messageStr) {
    let parsed;
    try {
      parsed = JSON.parse(messageStr);
    } catch (err) {
      logger.warn({ err: err.message }, 'Malformed JSON received on messages channel; dropping');
      return;
    }

    const envResult = pubSubEnvelopeSchema.safeParse(parsed);
    if (!envResult.success) {
      logger.warn({ issues: envResult.error.issues }, 'Invalid Pub/Sub envelope received; dropping');
      return;
    }

    const envelope = envResult.data;

    if (envelope.event === 'message.created') {
      const payloadResult = messageCreatedPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid message.created payload received; dropping');
        return;
      }

      const { recipientUserId, message } = payloadResult.data;
      const recipientSockets = connectionManager.getUserConnections(recipientUserId);
      if (recipientSockets.length > 0) {
        const frame = formatWsReceiveMessage({
          id: message.id,
          from: message.from,
          name: message.name,
          content: message.content,
          createdAt: message.createdAt,
        });
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else if (envelope.event === 'group_message.created') {
      const payloadResult = groupMessageCreatedPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid group_message.created payload received; dropping');
        return;
      }

      const { recipientUserIds, message } = payloadResult.data;
      const frame = formatWsReceiveGroupMessage({
        id: message.id,
        groupId: message.groupId,
        groupName: message.groupName,
        from: message.from,
        name: message.name,
        content: message.content,
        createdAt: message.createdAt,
      });

      for (const recipientUserId of recipientUserIds) {
        const recipientSockets = connectionManager.getUserConnections(recipientUserId);
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else if (envelope.event === 'typing' || envelope.event === 'stop_typing') {
      const payloadResult = directTypingPubSubPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid direct typing payload received; dropping');
        return;
      }

      const { recipientUserId, userId } = payloadResult.data;
      const recipientSockets = connectionManager.getUserConnections(recipientUserId);
      if (recipientSockets.length > 0) {
        const frame = envelope.event === 'typing' ? formatWsTyping({ userId }) : formatWsStopTyping({ userId });
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else if (envelope.event === 'group_typing' || envelope.event === 'group_stop_typing') {
      const payloadResult = groupTypingPubSubPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid group typing payload received; dropping');
        return;
      }

      const { recipientUserIds, groupId, userId } = payloadResult.data;
      const frame =
        envelope.event === 'group_typing'
          ? formatWsGroupTyping({ groupId, userId })
          : formatWsGroupStopTyping({ groupId, userId });

      for (const recipientUserId of recipientUserIds) {
        const recipientSockets = connectionManager.getUserConnections(recipientUserId);
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else if (envelope.event === 'delivered_messages') {
      const payloadResult = receiptPubSubPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid delivered_messages payload received; dropping');
        return;
      }

      const { recipientUserId, messageIds } = payloadResult.data;
      const recipientSockets = connectionManager.getUserConnections(recipientUserId);
      if (recipientSockets.length > 0) {
        const frame = formatWsDeliveredMessages({ messageIds });
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else if (envelope.event === 'read_messages') {
      const payloadResult = receiptPubSubPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid read_messages payload received; dropping');
        return;
      }

      const { recipientUserId, messageIds } = payloadResult.data;
      const recipientSockets = connectionManager.getUserConnections(recipientUserId);
      if (recipientSockets.length > 0) {
        const frame = formatWsReadMessages({ messageIds });
        for (const ws of recipientSockets) {
          sendWsSafe(ws, frame);
        }
      }
    } else {
      logger.warn({ event: envelope.event }, 'Unsupported Pub/Sub event type on messages channel; ignoring');
    }
  }

  function handleIncomingMembership(messageStr) {
    let parsed;
    try {
      parsed = JSON.parse(messageStr);
    } catch (err) {
      logger.warn({ err: err.message }, 'Malformed JSON received on membership channel; dropping');
      return;
    }

    const envResult = pubSubEnvelopeSchema.safeParse(parsed);
    if (!envResult.success) {
      logger.warn({ issues: envResult.error.issues }, 'Invalid Pub/Sub envelope received on membership channel; dropping');
      return;
    }

    const envelope = envResult.data;
    if (envelope.event === 'membership.invalidated') {
      const payloadResult = membershipInvalidatedPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn({ issues: payloadResult.error.issues }, 'Invalid membership.invalidated payload; dropping');
        return;
      }

      const { groupId } = payloadResult.data;
      membershipCache.delete(groupId);
      logger.debug({ groupId }, 'Invalidated group membership cache from Pub/Sub event');
    } else {
      logger.warn({ event: envelope.event }, 'Unsupported Pub/Sub event type on membership channel; ignoring');
    }
  }

  function handleIncomingPresence(messageStr) {
    let parsed;
    try {
      parsed = JSON.parse(messageStr);
    } catch (err) {
      logger.warn({ err: err.message }, 'Malformed JSON received on presence channel; dropping');
      return;
    }

    const envResult = pubSubEnvelopeSchema.safeParse(parsed);
    if (!envResult.success) {
      logger.warn({ issues: envResult.error.issues }, 'Invalid Pub/Sub envelope received on presence channel; dropping');
      return;
    }

    const envelope = envResult.data;
    const payloadResult = presencePubSubPayloadSchema.safeParse(envelope.payload);
    if (!payloadResult.success) {
      logger.warn({ issues: payloadResult.error.issues }, 'Invalid presence payload received; dropping');
      return;
    }

    const { userId } = payloadResult.data;
    const allSockets = connectionManager.getAllConnections();

    if (envelope.event === 'presence.online') {
      const frame = formatWsOnline({ userId });
      for (const ws of allSockets) {
        sendWsSafe(ws, frame);
      }
      logger.debug({ userId, recipientCount: allSockets.length }, 'Broadcast presence.online to local connections');
    } else if (envelope.event === 'presence.offline') {
      const frame = formatWsOffline({ userId });
      for (const ws of allSockets) {
        sendWsSafe(ws, frame);
      }
      logger.debug({ userId, recipientCount: allSockets.length }, 'Broadcast presence.offline to local connections');
    } else {
      logger.warn({ event: envelope.event }, 'Unsupported Pub/Sub event type on presence channel; ignoring');
    }
  }

  // Stable named handler references
  const onMessageHandler = (channel, messageStr) => {
    if (channel === CHANNEL_MESSAGES) {
      handleIncomingMessage(messageStr);
    } else if (channel === CHANNEL_MEMBERSHIP) {
      handleIncomingMembership(messageStr);
    } else if (channel === CHANNEL_PRESENCE) {
      handleIncomingPresence(messageStr);
    }
  };

  const onDisconnected = (eventType) => {
    connectionGeneration++;
    membershipCache.setBypassed(true);
    activeSubscriptions.clear();
    logger.warn(
      { eventType, connectionGeneration },
      'Redis subscriber disconnected; subscriptions marked inactive and cache reads bypassed'
    );
  };

  const onCloseHandler = () => onDisconnected('close');
  const onEndHandler = () => onDisconnected('end');
  const onReconnectingHandler = () => onDisconnected('reconnecting');

  const onReadyHandler = () => {
    if (!isStarted || isClosing || isClosed) return;
    const gen = ++connectionGeneration;
    restoreSubscriptions(gen).catch((err) => {
      logger.error({ err: err.message }, 'Subscription restoration error on ready event');
    });
  };

  function registerListeners() {
    if (listenersRegistered) return;
    subscriber.on('message', onMessageHandler);
    subscriber.on('close', onCloseHandler);
    subscriber.on('end', onEndHandler);
    subscriber.on('reconnecting', onReconnectingHandler);
    subscriber.on('ready', onReadyHandler);
    listenersRegistered = true;
  }

  function removeListeners() {
    if (!listenersRegistered) return;
    subscriber.removeListener('message', onMessageHandler);
    subscriber.removeListener('close', onCloseHandler);
    subscriber.removeListener('end', onEndHandler);
    subscriber.removeListener('reconnecting', onReconnectingHandler);
    subscriber.removeListener('ready', onReadyHandler);
    listenersRegistered = false;
  }

  function waitForSubscriberReady(sub, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let timer = null;
      let isSettled = false;

      const cleanup = () => {
        isSettled = true;
        if (timer) clearTimeout(timer);
        sub.removeListener('ready', onReady);
        sub.removeListener('end', onEnd);
        cancelReadinessWait = null;
      };

      const onReady = () => {
        if (isSettled) return;
        cleanup();
        resolve();
      };

      const onEnd = () => {
        if (isSettled) return;
        cleanup();
        reject(new Error('Redis subscriber connection ended before reaching ready state'));
      };

      cancelReadinessWait = (cancelErr) => {
        if (isSettled) return;
        cleanup();
        reject(cancelErr);
      };

      // 1. Attach temporary listeners FIRST
      sub.once('ready', onReady);
      sub.once('end', onEnd);

      // 2. Recheck status immediately after attaching listeners
      if (sub.status === 'ready') {
        cleanup();
        resolve();
        return;
      }

      // 3. Set timeout
      timer = setTimeout(() => {
        if (isSettled) return;
        cleanup();
        reject(new Error(`Timed out waiting for Redis subscriber to become ready (${timeoutMs}ms)`));
      }, timeoutMs);

      // 4. Initiate connect only if not already connecting
      if (sub.status !== 'connecting') {
        sub.connect().catch((err) => {
          if (!isSettled) {
            cleanup();
            reject(err);
          }
        });
      }
    });
  }

  async function restoreSubscriptions(gen, { isInitial = false } = {}) {
    if (restorePromise) {
      try {
        await restorePromise;
      } catch {}
    }

    if (gen !== connectionGeneration || subscriber.status !== 'ready') {
      membershipCache.setBypassed(true);
      if (isInitial) {
        throw new Error(`Initial Redis subscription aborted: subscriber is '${subscriber.status}'`);
      }
      return;
    }

    const task = (async () => {
      membershipCache.setBypassed(true);
      activeSubscriptions.clear();

      try {
        await subscriber.subscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP, CHANNEL_PRESENCE);

        // Record all requested channels only after the promise successfully resolves
        activeSubscriptions.add(CHANNEL_MESSAGES);
        activeSubscriptions.add(CHANNEL_MEMBERSHIP);
        activeSubscriptions.add(CHANNEL_PRESENCE);

        // Verify that all channels are present
        const hasMessages = activeSubscriptions.has(CHANNEL_MESSAGES);
        const hasMembership = activeSubscriptions.has(CHANNEL_MEMBERSHIP);
        const hasPresence = activeSubscriptions.has(CHANNEL_PRESENCE);
        const allActive = hasMessages && hasMembership && hasPresence;

        // Verify connectionGeneration still matches and subscriber.status is ready
        if (!allActive || gen !== connectionGeneration || subscriber.status !== 'ready') {
          membershipCache.setBypassed(true);
          activeSubscriptions.clear();
          const err = new Error(
            `Subscription confirmation incomplete: messages=${hasMessages}, membership=${hasMembership}, presence=${hasPresence}, status=${subscriber.status}`
          );
          if (isInitial) throw err;
          logger.warn({ err: err.message }, 'Subscription verification incomplete; keeping cache bypassed');
          return;
        }

        membershipCache.clear();
        membershipCache.setBypassed(false);

        logger.info(
          { connectionGeneration: gen },
          'All three Redis subscriptions confirmed via subscribe command, cache cleared, bypass disabled'
        );
      } catch (err) {
        membershipCache.setBypassed(true);
        activeSubscriptions.clear();
        logger.error({ err: err.message, connectionGeneration: gen }, 'Failed to confirm Redis subscriptions');
        throw err;
      }
    })();

    restorePromise = task;
    try {
      await task;
    } finally {
      if (restorePromise === task) {
        restorePromise = null;
      }
    }
  }

  return {
    /**
     * Initializes the subscriber connection, registers listeners once, and confirms subscriptions to both channels.
     * Throws if connection or subscription fails, ensuring fail-closed startup.
     *
     * @returns {Promise<void>}
     */
    async start() {
      if (isClosing || isClosed) {
        throw new Error('Cannot start Pub/Sub: manager is closing or closed');
      }

      if (
        isStarted &&
        activeSubscriptions.has(CHANNEL_MESSAGES) &&
        activeSubscriptions.has(CHANNEL_MEMBERSHIP) &&
        activeSubscriptions.has(CHANNEL_PRESENCE)
      ) {
        return;
      }

      if (startPromise) {
        return startPromise;
      }

      startPromise = (async () => {
        // Option A: Register permanent lifecycle listeners exactly once across retries
        registerListeners();

        try {
          await waitForSubscriberReady(subscriber);

          if (isClosing || isClosed) {
            throw new Error('Pub/Sub closed while waiting for subscriber readiness');
          }

          const startGen = ++connectionGeneration;
          await restoreSubscriptions(startGen, { isInitial: true });

          const hasMessages = activeSubscriptions.has(CHANNEL_MESSAGES);
          const hasMembership = activeSubscriptions.has(CHANNEL_MEMBERSHIP);
          const hasPresence = activeSubscriptions.has(CHANNEL_PRESENCE);

          if (
            !hasMessages ||
            !hasMembership ||
            !hasPresence ||
            startGen !== connectionGeneration ||
            subscriber.status !== 'ready'
          ) {
            throw new Error(
              `pubsub.start() failed: subscriptions not active on connection generation ${startGen} (status=${subscriber.status})`
            );
          }

          isStarted = true;
        } catch (err) {
          isStarted = false;
          membershipCache.setBypassed(true);
          throw err;
        } finally {
          startPromise = null;
        }
      })();

      return startPromise;
    },

    /**
     * Publishes a message.created event to Redis Pub/Sub.
     * Never throws; failures are logged so database commit and sender ACK remain unaffected.
     *
     * @param {Object} params
     * @param {string} params.recipientUserId - Target recipient user UUID
     * @param {Object} params.message - Message DTO
     * @returns {Promise<void>}
     */
    async publishMessageCreated({ recipientUserId, message }) {
      try {
        const payloadStr = formatPubSubMessageCreated({ recipientUserId, message });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ messageId: message.id, recipientUserId }, 'Published message.created to Redis Pub/Sub');
      } catch (err) {
        logger.warn(
          { err: err.message, messageId: message.id, recipientUserId },
          'Failed to publish message.created to Redis Pub/Sub'
        );
      }
    },

    /**
     * Publishes a group_message.created event to Redis Pub/Sub.
     * Never throws; failures are logged so database commit and sender ACK remain unaffected.
     *
     * @param {Object} params
     * @param {Array<string>} params.recipientUserIds - Target recipient user UUIDs
     * @param {Object} params.message - Group message payload
     * @returns {Promise<void>}
     */
    async publishGroupMessageCreated({ recipientUserIds, message }) {
      try {
        const payloadStr = formatPubSubGroupMessageCreated({ recipientUserIds, message });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ messageId: message.id, recipientCount: recipientUserIds.length }, 'Published group_message.created to Redis Pub/Sub');
      } catch (err) {
        logger.error(
          { err: err.message, messageId: message.id, recipientCount: recipientUserIds?.length },
          'Failed to publish group_message.created to Redis Pub/Sub'
        );
      }
    },

    /**
     * Publishes a direct typing/stop_typing event to Redis Pub/Sub.
     *
     * @param {Object} params
     * @param {string} params.recipientUserId - Target recipient user UUID
     * @param {string} params.userId - Initiating sender user UUID
     * @param {boolean} [params.isTyping=true] - True for typing, false for stop_typing
     * @returns {Promise<void>}
     */
    async publishDirectTyping({ recipientUserId, userId, isTyping = true }) {
      try {
        const event = isTyping ? 'typing' : 'stop_typing';
        const payloadStr = formatPubSubDirectTyping({ event, recipientUserId, userId });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ event, recipientUserId, userId }, 'Published direct typing to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, recipientUserId, userId }, 'Failed to publish direct typing to Redis Pub/Sub');
      }
    },

    /**
     * Publishes a group_typing/group_stop_typing event to Redis Pub/Sub.
     *
     * @param {Object} params
     * @param {Array<string>} params.recipientUserIds - Target recipient user UUIDs (excluding sender)
     * @param {string} params.groupId - Group UUID
     * @param {string} params.userId - Initiating sender user UUID
     * @param {boolean} [params.isTyping=true] - True for group_typing, false for group_stop_typing
     * @returns {Promise<void>}
     */
    async publishGroupTyping({ recipientUserIds, groupId, userId, isTyping = true }) {
      try {
        const event = isTyping ? 'group_typing' : 'group_stop_typing';
        const payloadStr = formatPubSubGroupTyping({ event, recipientUserIds, groupId, userId });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ event, groupId, recipientCount: recipientUserIds.length }, 'Published group typing to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, groupId, recipientCount: recipientUserIds?.length }, 'Failed to publish group typing to Redis Pub/Sub');
      }
    },

    /**
     * Publishes a membership.invalidated event to Redis Pub/Sub on relay:pubsub:membership.
     *
     * @param {Object} params
     * @param {string} params.groupId - Group UUID
     * @returns {Promise<void>}
     */
    async publishMembershipInvalidated({ groupId }) {
      try {
        const payloadStr = formatPubSubMembershipInvalidated({ groupId });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MEMBERSHIP, payloadStr);
        logger.debug({ groupId }, 'Published membership.invalidated to Redis Pub/Sub');
      } catch (err) {
        logger.error({ err: err.message, groupId }, 'Failed to publish membership.invalidated to Redis Pub/Sub');
      }
    },

    /**
     * Publishes a delivered_messages event to Redis Pub/Sub on relay:pubsub:messages.
     *
     * @param {Object} params
     * @param {string} params.recipientUserId - Target user UUID (original sender)
     * @param {Array<string>} params.messageIds - Message UUIDs newly delivered
     * @returns {Promise<void>}
     */
    async publishDeliveredMessages({ recipientUserId, messageIds }) {
      try {
        const payloadStr = formatPubSubDeliveredMessages({ recipientUserId, messageIds });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ recipientUserId, count: messageIds.length }, 'Published delivered_messages to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, recipientUserId, count: messageIds?.length }, 'Failed to publish delivered_messages to Redis Pub/Sub');
        throw err;
      }
    },

    /**
     * Publishes a read_messages event to Redis Pub/Sub on relay:pubsub:messages.
     *
     * @param {Object} params
     * @param {string} params.recipientUserId - Target user UUID (original sender)
     * @param {Array<string>} params.messageIds - Message UUIDs newly marked read
     * @returns {Promise<void>}
     */
    async publishReadMessages({ recipientUserId, messageIds }) {
      try {
        const payloadStr = formatPubSubReadMessages({ recipientUserId, messageIds });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_MESSAGES, payloadStr);
        logger.debug({ recipientUserId, count: messageIds.length }, 'Published read_messages to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, recipientUserId, count: messageIds?.length }, 'Failed to publish read_messages to Redis Pub/Sub');
        throw err;
      }
    },

    /**
     * Publishes a presence.online transition event to Redis Pub/Sub.
     *
     * @param {Object} params
     * @param {string} params.userId - Online user UUID
     * @returns {Promise<void>}
     */
    async publishPresenceOnline({ userId }) {
      try {
        const payloadStr = formatPubSubPresenceOnline({ userId });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_PRESENCE, payloadStr);
        logger.debug({ userId }, 'Published presence.online to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, userId }, 'Failed to publish presence.online to Redis Pub/Sub');
        throw err;
      }
    },

    /**
     * Publishes a presence.offline transition event to Redis Pub/Sub.
     *
     * @param {Object} params
     * @param {string} params.userId - Offline user UUID
     * @returns {Promise<void>}
     */
    async publishPresenceOffline({ userId }) {
      try {
        const payloadStr = formatPubSubPresenceOffline({ userId });

        if (publisher.status !== 'ready' && publisher.status !== 'connecting') {
          await publisher.connect().catch(() => {});
        }

        await publisher.publish(CHANNEL_PRESENCE, payloadStr);
        logger.debug({ userId }, 'Published presence.offline to Redis Pub/Sub');
      } catch (err) {
        logger.warn({ err: err.message, userId }, 'Failed to publish presence.offline to Redis Pub/Sub');
        throw err;
      }
    },

    /**
     * Cleanly unsubscribes, removes listeners, and closes the subscriber connection.
     * Coordinates with in-flight startPromise and permanently enforces cache bypass.
     *
     * @returns {Promise<void>}
     */
    async close() {
      if (closePromise) {
        return closePromise;
      }

      closePromise = (async () => {
        isClosing = true;

        // Invalidate in-flight restorations and enforce cache bypass
        connectionGeneration++;
        membershipCache.setBypassed(true);

        // Abort in-flight readiness wait if active
        if (cancelReadinessWait) {
          cancelReadinessWait(new Error('Pub/Sub closed while waiting for subscriber readiness'));
          cancelReadinessWait = null;
        }

        // Await in-flight startPromise to settle
        if (startPromise) {
          try {
            await startPromise;
          } catch {}
        }

        // Remove permanent lifecycle listeners cleanly
        removeListeners();

        // Unsubscribe and disconnect subscriber
        try {
          if (subscriber.status !== 'end') {
            await subscriber.unsubscribe(CHANNEL_MESSAGES, CHANNEL_MEMBERSHIP, CHANNEL_PRESENCE).catch(() => {});
            if (subscriber.status !== 'end') {
              await subscriber.quit().catch(() => {});
              if (subscriber.status !== 'end') {
                await new Promise((resolve) => {
                  if (subscriber.status === 'end') return resolve();
                  subscriber.once('end', resolve);
                  setTimeout(resolve, 100);
                });
              }
            }
          }
        } catch {}

        isStarted = false;
        activeSubscriptions.clear();
        isClosed = true;

        membershipCache.setBypassed(true);
        logger.info('Pub/Sub manager closed cleanly');
      })();

      return closePromise;
    },

    /**
     * Returns true if the client is currently confirmed subscribed to the channel.
     *
     * @param {string} channel
     * @returns {boolean}
     */
    isSubscribedTo(channel) {
      return activeSubscriptions.has(channel);
    },

    /**
     * Returns the number of active 'message' listeners on the subscriber client (for testing).
     *
     * @returns {number}
     */
    getMessageListenerCount() {
      return subscriber.listenerCount('message');
    },

    /**
     * Returns the number of active listeners for an event on the subscriber client (for testing).
     *
     * @param {string} event
     * @returns {number}
     */
    getListenerCount(event) {
      return subscriber.listenerCount(event);
    },

    /**
     * Returns the current connection generation (for testing).
     *
     * @returns {number}
     */
    getConnectionGeneration() {
      return connectionGeneration;
    },
  };
}
