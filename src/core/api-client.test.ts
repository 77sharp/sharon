import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiClient } from './api-client.js';

describe('ApiClient', () => {
  let client: ApiClient;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    client = new ApiClient('http://localhost:7333');
    fetchMock = vi.fn();
    global.fetch = fetchMock;
  });

  describe('constructor', () => {
    it('should use default URL when none provided', () => {
      const defaultClient = new ApiClient();
      expect(defaultClient).toBeDefined();
    });

    it('should use custom URL', () => {
      const customClient = new ApiClient('http://custom:8080');
      expect(customClient).toBeDefined();
    });

    it('should strip trailing slash from URL', () => {
      const clientWithSlash = new ApiClient('http://localhost:7333/');
      expect(clientWithSlash).toBeDefined();
    });
  });

  describe('getStatus', () => {
    it('should return server status on success', async () => {
      const mockStatus = { running: true, model: 'Qwen3.5-9B-Q4_K_M' };
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockStatus)
      });

      const status = await client.getStatus();
      expect(status.running).toBe(true);
      expect(status.model).toBe('Qwen3.5-9B-Q4_K_M');
    });

    it('should throw error on failure', async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(client.getStatus()).rejects.toThrow('Failed to get status');
    });
  });

  describe('getModels', () => {
    it('should return model list', async () => {
      const mockModels = {
        object: 'list',
        data: [{ id: 'model1', object: 'model', ownedBy: 'local' }]
      };
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockModels)
      });

      const models = await client.getModels();
      expect(models.object).toBe('list');
      expect(models.data).toHaveLength(1);
    });
  });

  describe('switchModel', () => {
    it('should send switch request', async () => {
      fetchMock.mockResolvedValueOnce({ ok: true });
      await client.switchModel('new-model');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:7333/api/switch',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ modelName: 'new-model' })
        })
      );
    });
  });

  describe('chat', () => {
    it('should send chat request and return response', async () => {
      const mockResponse = {
        id: 'chatcmpl-123',
        object: 'chat.completion',
        created: Date.now(),
        model: 'Qwen3.5-9B-Q4_K_M',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello!' },
            finishReason: 'stop'
          }
        ],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
      };

      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      });

      const response = await client.chat({
        messages: [{ role: 'user', content: 'Hi' }]
      });

      expect(response.choices[0].message.content).toBe('Hello!');
    });

    it('should handle API errors', async () => {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ error: { message: 'Model not loaded' } })
      });

      await expect(
        client.chat({ messages: [{ role: 'user', content: 'Hi' }] })
      ).rejects.toThrow('Model not loaded');
    });
  });

  describe('buildMessages', () => {
    it('should build messages with system prompt', () => {
      const messages = client.buildMessages('Hello', [], 'System prompt');
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe('system');
      expect(messages[1].role).toBe('user');
    });

    it('should build messages without system prompt', () => {
      const messages = client.buildMessages('Hello', []);
      expect(messages).toHaveLength(1);
      expect(messages[0].role).toBe('user');
    });

    it('should include history', () => {
      const history = [{ role: 'user' as const, content: 'Previous' }];
      const messages = client.buildMessages('Hello', history);
      expect(messages).toHaveLength(2);
    });
  });
});
