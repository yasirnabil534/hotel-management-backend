import { retryWrite } from './checkout';

describe('concurrent stay writes', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('recovers after a burst of transient write conflicts', async () => {
    const write = jest.fn().mockResolvedValue('saved');
    for (let i = 0; i < 5; i++) write.mockRejectedValueOnce({ code: 'P2034' });
    const result = retryWrite(write);
    await jest.runAllTimersAsync();
    await expect(result).resolves.toBe('saved');
    expect(write).toHaveBeenCalledTimes(6);
  });

  it('returns a safe busy response if contention persists', async () => {
    const write = jest.fn().mockRejectedValue({
      code: 'P2034',
      message: 'Database internals',
    });
    const check = expect(retryWrite(write)).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('This stay is busy'),
    });
    await jest.runAllTimersAsync();
    await check;
    expect(write.mock.calls.length).toBeLessThanOrEqual(11);
  });

  it('does not repeat a business rule rejection', async () => {
    const error = new Error('Order cannot be cancelled');
    const write = jest.fn().mockRejectedValue(error);
    await expect(retryWrite(write)).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
