import createMockLogger from '../test-utils/mockLogger';
import { vi as jest, type Mock } from 'vitest';

type Handler = (...args: unknown[]) => unknown;

interface SocketMock {
  id: string;
  handshake: Record<string, unknown>;
  data: Record<string, string>;
  handlers: Record<string, Handler>;
  on: Mock;
  emit: Mock;
  disconnect: Mock;
}

interface IoMock {
  middleware: Handler | null;
  connectionHandler: Handler | null;
  close: Mock;
  use: Mock;
  on: Mock;
}

type MockModule = Record<string, Mock>;

function createSocket(id: string, handshake: Record<string, unknown> = {}): SocketMock {
  const handlers: Record<string, Handler> = {};

  return {
    id,
    handshake,
    data: {},
    handlers,
    on: jest.fn((event: string, handler: Handler) => {
      handlers[event] = handler;
    }),
    emit: jest.fn(),
    disconnect: jest.fn()
  };
}

describe('websocketService', () => {
  let ioMock: IoMock;
  let socketFactory: Mock;
  let databaseMock: MockModule;
  let authMock: MockModule;
  let websocketService: ReturnType<typeof require>;

  beforeEach(async () => {
    jest.resetModules();

    ioMock = {
      middleware: null,
      connectionHandler: null,
      close: jest.fn((callback?: () => void) => callback?.()),
      use: jest.fn((handler: Handler) => {
        ioMock.middleware = handler;
      }),
      on: jest.fn((event: string, handler: Handler) => {
        if (event === 'connection') {
          ioMock.connectionHandler = handler;
        }
      })
    };

    socketFactory = jest.fn(function () { return ioMock; });
    databaseMock = {
      findSessionByTokenHash: jest.fn(() => null),
      listUserSources: jest.fn(() => []),
      touchUserActivity: jest.fn()
    };
    authMock = {
      resolveAuthenticatedSession: jest.fn(() => ({
        session: {
          tokenHash: 'session-hash-1',
          expiresAt: new Date(Date.now() + 60000).toISOString()
        },
        user: {
          id: 'user-1',
          username: 'alice'
        }
      }))
    };

    jest.doMock('socket.io', () => ({ Server: socketFactory }));
    jest.doMock('../utils/logger', () => ({ default: createMockLogger() }));
    jest.doMock('../utils/networkConfig', () => ({ default: {
      getAllowedOrigins: jest.fn(() => ['http://localhost:3000']),
      isOriginAllowed: jest.fn(() => true)
    } }));
    jest.doMock('../utils/browserSecurity', () => ({ default: {
      hasSameOriginRequestHeaders: jest.fn((request) => {
        const origin = request.headers?.origin;
        return !origin || origin === 'http://localhost:3000';
      })
    } }));
    jest.doMock('./database', () => ({ default: databaseMock }));
    jest.doMock('../utils/auth', () => ({ default: authMock }));

    websocketService = (await import('./websocketService')).default;
    websocketService.initialize({});
  });

  test.each([null, [], 'filters', { search: {} }, { search: 'x'.repeat(501) },
    { topics: Array(41).fill('topic') }, { sourceIds: ['x'.repeat(121)] }, { recentHours: {} }])('rejects malformed subscriptions before database work: %j', (filters) => {
    const socket = createSocket('invalid-subscription');
    socket.data.userId = 'user-1';
    ioMock.connectionHandler!(socket);

    expect(() => socket.handlers['subscribe:filters'](filters)).not.toThrow();
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(databaseMock.touchUserActivity).not.toHaveBeenCalled();
  });

  test('bounds database work during a subscription burst', () => {
    const socket = createSocket('burst-subscription');
    socket.data.userId = 'user-1';
    ioMock.connectionHandler!(socket);

    for (let index = 0; index < 1000; index += 1) socket.handlers['subscribe:filters']({});

    expect(databaseMock.touchUserActivity).toHaveBeenCalledTimes(30);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });

  test('contains database failures in subscription handlers', () => {
    const socket = createSocket('failed-subscription');
    ioMock.connectionHandler!(socket);
    databaseMock.touchUserActivity.mockImplementation(() => { throw new Error('Database unavailable'); });
    expect(() => socket.handlers['subscribe:filters']({})).not.toThrow();
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  test('authenticates a socket from its backend session cookie and ignores auth payload tokens', () => {
    const socket = createSocket('socket-1', {
      auth: { token: 'legacy-session-token' },
      headers: { cookie: 'newsflow_session=cookie-token' }
    });
    const next = jest.fn();

    ioMock.middleware!(socket, next);

    expect(authMock.resolveAuthenticatedSession).toHaveBeenCalledWith({
      headers: { cookie: 'newsflow_session=cookie-token' },
      renew: false,
      touchActivitySeconds: 60
    });
    expect(socket.data).toMatchObject({
      userId: 'user-1',
      username: 'alice',
      sessionTokenHash: 'session-hash-1'
    });
    expect(next).toHaveBeenCalledWith();
  });

  test('rejects sockets without a valid session token', () => {
    const socket = createSocket('socket-2', {
      auth: {},
      headers: {}
    });
    const next = jest.fn();

    authMock.resolveAuthenticatedSession.mockImplementation(() => {
      throw new Error('Authentication required');
    });

    ioMock.middleware!(socket, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'WebSocket auth failed: Authentication required' }));
  });

  test('accepts same-origin websocket handshakes directly', () => {
    const allowRequest = socketFactory.mock.calls[0][1].allowRequest;
    const callback = jest.fn();

    allowRequest({ headers: { origin: 'http://localhost:3000' } }, callback);

    expect(callback).toHaveBeenCalledWith(null, true);
  });

  test('rejects cross-origin websocket handshakes', () => {
    const allowRequest = socketFactory.mock.calls[0][1].allowRequest;
    const callback = jest.fn();

    allowRequest({ headers: { origin: 'https://evil.example' } }, callback);

    expect(callback).toHaveBeenCalledWith('Origin not allowed', false);
  });

  test('closes Socket.IO during shutdown', () => {
    const callback = jest.fn();

    websocketService.shutdown(callback);

    expect(ioMock.close).toHaveBeenCalledWith(callback);
  });

  test('broadcasts news only to matching sockets', () => {
    const socketOne = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socketOne.data.userId = 'user-1';
    const socketTwo = createSocket('socket-2', { auth: { token: 'token-2' }, headers: {} });
    socketTwo.data.userId = 'user-2';

    ioMock.connectionHandler!(socketOne);
    ioMock.connectionHandler!(socketTwo);

    socketOne.handlers['subscribe:filters']({ topics: ['Politics'], sourceIds: ['ansa'] });
    socketTwo.handlers['subscribe:filters']({ topics: ['Science'], sourceIds: ['bbc'] });

    websocketService.broadcastNewsUpdate([
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        topics: ['Politics'],
        items: [{ sourceId: 'ansa' }]
      },
      {
        id: 'group-2',
        ownerUserId: 'user-2',
        topics: ['Science'],
        items: [{ sourceId: 'bbc' }]
      }
    ]);

    const socketOnePayload = socketOne.emit.mock.calls[0][1];
    const socketTwoPayload = socketTwo.emit.mock.calls[0][1];
    expect(socketOnePayload).toEqual({
      count: 1,
      groupIds: ['group-1'],
      timestamp: expect.any(String)
    });
    expect(socketTwoPayload).toEqual({
      count: 1,
      groupIds: ['group-2'],
      timestamp: expect.any(String)
    });
  });

  test('matches a publisher filter even when a sibling custom feed is excluded', () => {
    const socket = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socket.data.userId = 'user-1';
    databaseMock.listUserSources.mockReturnValue([
      {
        id: 'custom-feed-1',
        name: 'Daily Example',
        url: 'https://feeds.example.com/rss.xml',
        language: 'en',
        userId: 'user-1',
        isActive: true
      },
      { id: 'custom-feed-2', name: 'Weekly Example', url: 'https://feeds.example.com/weekly.xml', userId: 'user-1' }
    ]);

    ioMock.connectionHandler!(socket);
    socket.handlers['subscribe:filters']({ sourceIds: ['example.com'], excludedSourceIds: ['custom-feed-2'] });

    websocketService.broadcastNewsUpdate([
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        topics: ['Economia'],
        items: [{ sourceId: 'custom-feed-1', source: 'Daily Example' }]
      },
      {
        id: 'group-2',
        ownerUserId: 'user-1',
        items: [{ sourceId: 'example.com', rawSourceId: 'custom-feed-2' }]
      }
    ]);

    expect(socket.emit).toHaveBeenCalledWith('news:update', expect.objectContaining({
      count: 1,
      groupIds: ['group-1']
    }));
  });

  test('matches news updates against search and recent-hours subscriptions', () => {
    const matchingSocket = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    matchingSocket.data.userId = 'user-1';
    const staleSocket = createSocket('socket-2', { auth: { token: 'token-2' }, headers: {} });
    staleSocket.data.userId = 'user-1';

    ioMock.connectionHandler!(matchingSocket);
    ioMock.connectionHandler!(staleSocket);

    matchingSocket.handlers['subscribe:filters']({ search: 'economy', recentHours: 2 });
    staleSocket.handlers['subscribe:filters']({ search: 'economy', recentHours: 1 });

    websocketService.broadcastNewsUpdate([
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        title: 'Economy rebounds at close',
        description: 'Markets finish higher after a volatile session.',
        pubDate: new Date(Date.now() - (30 * 60 * 1000)).toISOString(),
        topics: ['Economy'],
        items: [{ sourceId: 'ansa', title: 'Economy rebounds at close' }]
      },
      {
        id: 'group-2',
        ownerUserId: 'user-1',
        title: 'Economy outlook last week',
        description: 'A stale market wrap.',
        pubDate: new Date(Date.now() - (3 * 60 * 60 * 1000)).toISOString(),
        topics: ['Economy'],
        items: [{ sourceId: 'ansa', title: 'Economy outlook last week' }]
      }
    ]);

    expect(matchingSocket.emit).toHaveBeenCalledWith('news:update', expect.objectContaining({
      count: 1,
      groupIds: ['group-1']
    }));
    expect(staleSocket.emit).toHaveBeenCalledWith('news:update', expect.objectContaining({
      count: 1,
      groupIds: ['group-1']
    }));
  });

  test('does not broadcast groups from excluded sources or sub-sources', () => {
    const socket = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socket.data.userId = 'user-1';

    ioMock.connectionHandler!(socket);

    socket.handlers['subscribe:filters']({
      excludedSourceIds: ['ansa'],
      excludedSubSourceIds: ['ansa_world']
    });

    websocketService.broadcastNewsUpdate([
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        topics: ['Politics'],
        items: [{ sourceId: 'ansa', rawSourceId: 'ansa_politics' }]
      },
      {
        id: 'group-2',
        ownerUserId: 'user-1',
        topics: ['Politics'],
        items: [{ sourceId: 'reuters', rawSourceId: 'ansa_world' }]
      }
    ]);

    expect(socket.emit).not.toHaveBeenCalled();
  });

  test('deduplicates repeated group ids in a single broadcast payload', () => {
    const socket = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socket.data.userId = 'user-1';

    ioMock.connectionHandler!(socket);

    websocketService.broadcastNewsUpdate([
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        topics: ['Politics'],
        items: [{ sourceId: 'ansa' }]
      },
      {
        id: 'group-1',
        ownerUserId: 'user-1',
        topics: ['Politics'],
        items: [{ sourceId: 'ansa' }]
      }
    ]);

    expect(socket.emit).toHaveBeenCalledWith('news:update', expect.objectContaining({
      count: 1,
      groupIds: ['group-1']
    }));
    expect(socket.emit.mock.calls[0][1]).not.toHaveProperty('data');
  });

  test('broadcasts feed refresh events only to targeted users', () => {
    const socketOne = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socketOne.data.userId = 'user-1';
    const socketTwo = createSocket('socket-2', { auth: { token: 'token-2' }, headers: {} });
    socketTwo.data.userId = 'user-2';

    ioMock.connectionHandler!(socketOne);
    ioMock.connectionHandler!(socketTwo);

    websocketService.broadcastFeedRefresh({ userIds: ['user-1'], reason: 'topics' });

    expect(socketOne.emit).toHaveBeenCalledWith('news:update', {
      count: 1,
      groupIds: [],
      refresh: true,
      reason: 'topics',
      timestamp: expect.any(String)
    });
    expect(socketTwo.emit).not.toHaveBeenCalled();
  });

  test('logs failed emits during feed refresh broadcasts', async () => {
    const failingSocket = createSocket('socket-2', { auth: { token: 'token-2' }, headers: {} });
    failingSocket.emit.mockImplementation(() => {
      throw new Error('socket emit failed');
    });

    ioMock.connectionHandler!(failingSocket);

    websocketService.broadcastFeedRefresh();

    expect((await import('../utils/logger')).default.warn).toHaveBeenCalledWith(expect.stringContaining('socket emit failed'));
  });

  test('disconnects active sockets for a deleted user immediately', () => {
    const socketOne = createSocket('socket-1', { auth: { token: 'token-1' }, headers: {} });
    socketOne.data.userId = 'user-1';
    const socketTwo = createSocket('socket-2', { auth: { token: 'token-2' }, headers: {} });
    socketTwo.data.userId = 'user-2';

    ioMock.connectionHandler!(socketOne);
    ioMock.connectionHandler!(socketTwo);

    const disconnected = websocketService.disconnectUserSockets('user-1');

    expect(disconnected).toBe(1);
    expect(socketOne.disconnect).toHaveBeenCalledWith(true);
    expect(socketTwo.disconnect).not.toHaveBeenCalled();
    websocketService.broadcastFeedRefresh();
    expect(socketOne.emit).not.toHaveBeenCalled();
    expect(socketTwo.emit).toHaveBeenCalled();
  });

  test('disconnects only sockets authenticated by a revoked session', () => {
    const socketOne = createSocket('socket-1');
    socketOne.data = { userId: 'user-1', sessionTokenHash: 'session-hash-1' };
    const socketTwo = createSocket('socket-2');
    socketTwo.data = { userId: 'user-1', sessionTokenHash: 'session-hash-2' };
    ioMock.connectionHandler!(socketOne);
    ioMock.connectionHandler!(socketTwo);

    expect(websocketService.disconnectSessionSockets('session-hash-1')).toBe(1);
    expect(socketOne.disconnect).toHaveBeenCalledWith(true);
    expect(socketTwo.disconnect).not.toHaveBeenCalled();
  });

  test('disconnects a socket when its persisted session expires', () => {
    jest.useFakeTimers();
    const socket = createSocket('socket-1');
    socket.data = {
      userId: 'user-1',
      sessionTokenHash: 'expired-session',
      sessionExpiresAt: new Date(Date.now() + 1000).toISOString()
    };
    databaseMock.findSessionByTokenHash.mockReturnValue(null);

    try {
      ioMock.connectionHandler!(socket);
      jest.advanceTimersByTime(1000);
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
