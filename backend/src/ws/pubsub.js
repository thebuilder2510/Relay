import { logger } from '../core/utils/logger.js';
import { sendWsSafe } from './send.js';
import {
  pubSubEnvelopeSchema,
  messageCreatedPayloadSchema,
  groupMessageCreatedPayloadSchema,
  formatPubSubMessageCreated,
  formatPubSubGroupMessageCreated,
  formatWsReceiveMessage,
  formatWsReceiveGroupMessage,
} from './validator.js';

const CHANNEL_MESSAGES = 'relay:pubsub:messages';

/**
 * Factory creating an isolated Pub/Sub manager for a backend instance.
 *
 * @param {Object} options
 * @param {import('ioredis').Redis} options.publisher - Redis client for publishing
 * @param {import('ioredis').Redis} options.subscriber - Dedicated Redis client for subscriptions
 * @param {Object} options.connectionManager - Local ConnectionManager instance for socket lookup
 * @returns {Object} Pub/Sub controller
 */
export function createPubSub({ publisher, subscriber, connectionManager }) {
  let isSubscribed = false;
  let onMessageHandler = null;
  let onReconnectingHandler = null;
  let onReadyHandler = null;

  function handleIncomingMessage(messageStr) {
    let parsed;
    try {
      parsed = JSON.parse(messageStr);
    } catch (err) {
      logger.warn({ err: err.message }, 'Malformed JSON received on Redis Pub/Sub channel; dropping');
      return;
    }

    const envResult = pubSubEnvelopeSchema.safeParse(parsed);
    if (!envResult.success) {
      logger.warn(
        { issues: envResult.error.issues },
        'Invalid Pub/Sub envelope received; dropping'
      );
      return;
    }

    const envelope = envResult.data;

    if (envelope.event === 'message.created') {
      const payloadResult = messageCreatedPayloadSchema.safeParse(envelope.payload);
      if (!payloadResult.success) {
        logger.warn(
          { issues: payloadResult.error.issues },
          'Invalid message.created payload received; dropping'
        );
        return;
      }

      const { recipientUserId, message } = payloadResult.data;

      // Route to local sockets on this instance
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
        logger.warn(
          { issues: payloadResult.error.issues },
          'Invalid group_message.created payload received; dropping'
        );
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
    } else {
      logger.warn(
        { event: envelope.event },
        'Unsupported Pub/Sub event type; ignoring'
      );
      return;
    }
  }

  return {
    /**
     * Initializes the subscriber connection, registers listeners once, and subscribes to the messages channel.
     * Throws if connection or subscription fails, ensuring fail-closed startup.
     *
     * @returns {Promise<void>}
     */
    async start() {
      if (isSubscribed) return;

      if (subscriber.status !== 'ready' && subscriber.status !== 'connecting') {
        await subscriber.connect();
      }

      // Register message handler exactly once
      onMessageHandler = (channel, messageStr) => {
        if (channel === CHANNEL_MESSAGES) {
          handleIncomingMessage(messageStr);
        }
      };
      subscriber.on('message', onMessageHandler);

      // Register lifecycle loggers (ioredis restores subscriptions automatically upon reconnect)
      onReconnectingHandler = (delay) => {
        logger.warn({ delay }, 'Redis subscriber reconnecting...');
      };
      onReadyHandler = () => {
        logger.info('Redis subscriber connected and ready (automatic resubscription active)');
      };
      subscriber.on('reconnecting', onReconnectingHandler);
      subscriber.on('ready', onReadyHandler);

      // Subscribe to messages channel once
      await subscriber.subscribe(CHANNEL_MESSAGES);
      isSubscribed = true;
      logger.info({ channel: CHANNEL_MESSAGES }, 'Subscribed to Redis Pub/Sub channel successfully');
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
        logger.debug(
          { messageId: message.id, recipientUserId },
          'Published message.created to Redis Pub/Sub'
        );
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
        logger.debug(
          { messageId: message.id, recipientCount: recipientUserIds.length },
          'Published group_message.created to Redis Pub/Sub'
        );
      } catch (err) {
        logger.error(
          { err: err.message, messageId: message.id, recipientCount: recipientUserIds?.length },
          'Failed to publish group_message.created to Redis Pub/Sub'
        );
      }
    },

    /**
     * Cleanly unsubscribes, removes listeners, and closes the subscriber connection.
     *
     * @returns {Promise<void>}
     */
    async close() {
      isSubscribed = false;

      if (onMessageHandler) {
        subscriber.removeListener('message', onMessageHandler);
        onMessageHandler = null;
      }
      if (onReconnectingHandler) {
        subscriber.removeListener('reconnecting', onReconnectingHandler);
        onReconnectingHandler = null;
      }
      if (onReadyHandler) {
        subscriber.removeListener('ready', onReadyHandler);
        onReadyHandler = null;
      }

      try {
        await subscriber.unsubscribe(CHANNEL_MESSAGES).catch(() => {});
        await subscriber.quit().catch(() => {});
        if (subscriber.status !== 'end') {
          await new Promise((resolve) => {
            if (subscriber.status === 'end') return resolve();
            subscriber.once('end', resolve);
            setTimeout(resolve, 100);
          });
        }
      } catch {}
    },

    /**
     * Returns the number of active 'message' listeners on the subscriber client (for testing).
     *
     * @returns {number}
     */
    getMessageListenerCount() {
      return subscriber.listenerCount('message');
    },
  };
}
