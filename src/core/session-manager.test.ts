import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionManager, SessionStore } from './session-manager.js';

describe('SessionManager', () => {
  let session: SessionManager;

  beforeEach(() => {
    session = new SessionManager({
      model: 'test-model',
      systemPrompt: 'You are helpful'
    });
  });

  it('should create session with unique ID', () => {
    expect(session.id).toBeDefined();
    expect(session.id.length).toBeGreaterThan(0);
  });

  it('should have correct config', () => {
    expect(session.config.model).toBe('test-model');
    expect(session.config.systemPrompt).toBe('You are helpful');
  });

  it('should add messages', () => {
    session.addMessage({
      id: 'msg1',
      role: 'user',
      content: 'Hello',
      timestamp: new Date()
    });
    expect(session.getMessageCount()).toBe(1);
  });

  it('should get messages', () => {
    const msg = {
      id: 'msg1',
      role: 'user' as const,
      content: 'Hello',
      timestamp: new Date()
    };
    session.addMessage(msg);
    const messages = session.getMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('Hello');
  });

  it('should clear messages', () => {
    session.addMessage({
      id: 'msg1',
      role: 'user',
      content: 'Hello',
      timestamp: new Date()
    });
    session.clearMessages();
    expect(session.getMessageCount()).toBe(0);
  });

  it('should update config', () => {
    session.updateConfig({ temperature: 0.5 });
    expect(session.config.temperature).toBe(0.5);
  });

  it('should get last N messages', () => {
    for (let i = 0; i < 5; i++) {
      session.addMessage({
        id: `msg${i}`,
        role: 'user',
        content: `Message ${i}`,
        timestamp: new Date()
      });
    }
    const last3 = session.getLastNMessages(3);
    expect(last3).toHaveLength(3);
    expect(last3[0].content).toBe('Message 2');
  });

  it('should get messages by role', () => {
    session.addMessage({
      id: 'msg1',
      role: 'user',
      content: 'User msg',
      timestamp: new Date()
    });
    session.addMessage({
      id: 'msg2',
      role: 'assistant',
      content: 'Assistant msg',
      timestamp: new Date()
    });
    const userMsgs = session.getMessagesByRole('user');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0].content).toBe('User msg');
  });
});

describe('SessionStore', () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore();
  });

  it('should create sessions', () => {
    const session = store.create();
    expect(store.getCount()).toBe(1);
    expect(store.get(session.id)).toBeDefined();
  });

  it('should retrieve sessions by ID', () => {
    const session = store.create();
    const retrieved = store.get(session.id);
    expect(retrieved).toBe(session);
  });

  it('should remove sessions', () => {
    const session = store.create();
    expect(store.remove(session.id)).toBe(true);
    expect(store.get(session.id)).toBeUndefined();
  });

  it('should list all sessions', () => {
    store.create();
    store.create();
    store.create();
    expect(store.getAll()).toHaveLength(3);
  });

  it('should clear all sessions', () => {
    store.create();
    store.create();
    store.clear();
    expect(store.getCount()).toBe(0);
  });
});
