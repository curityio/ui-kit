/*
 * Copyright (C) 2026 Curity AB. All rights reserved.
 *
 * The contents of this file are the property of Curity AB.
 * You may not copy or use this file, in either source code
 * or executable form, except in compliance with terms
 * set by Curity AB.
 *
 * For further information, please contact Curity AB.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  forgetBotProtectionWindow,
  getBotProtectionParameters,
  UnsupportedBotProtectionProviderError,
  getBotProtectionToken,
  markBotProtectionReceived,
  INTERACTIVE_TIMEOUT_MS,
  RECAPTCHA_ENTERPRISE,
  resetBotProtectionState,
  scriptUrl,
  TOKEN_TIMEOUT_MS,
  TURNSTILE,
} from './bot-protection-token';
import type { HaapiBotProtection } from '../../data-access/types/haapi-step.types';

const turnstile: HaapiBotProtection = {
  provider: TURNSTILE,
  siteKey: 'site-key-1',
  action: 'login',
  tokenField: '_bot_protection_token',
};

const recaptcha: HaapiBotProtection = { ...turnstile, provider: RECAPTCHA_ENTERPRISE, siteKey: 'site key/2' };

type TestWindow = Record<string, unknown>;

describe('bot-protection tokens', () => {
  beforeEach(() => {
    resetBotProtectionState();
    // load scripts "instantly": call the onload callback when the script element is added
    vi.spyOn(document.head, 'appendChild').mockImplementation(node => {
      const src = (node as HTMLScriptElement).src;
      const callback = new URL(src).searchParams.get('onload')!;
      queueMicrotask(() => ((window as unknown as TestWindow)[callback] as () => void)());
      return node;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as TestWindow).turnstile;
    delete (window as unknown as TestWindow).grecaptcha;
    document.querySelectorAll('.bot-protection-widget').forEach(e => e.remove());
  });

  test('script URLs per provider', () => {
    expect(scriptUrl(turnstile)).toMatch(
      /^https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit&onload=/
    );
    expect(scriptUrl(recaptcha)).toMatch(
      /^https:\/\/www\.google\.com\/recaptcha\/enterprise\.js\?render=site%20key%2F2&onload=/
    );
    expect(() => scriptUrl({ ...turnstile, provider: 'hcaptcha' } as unknown as HaapiBotProtection)).toThrow(
      UnsupportedBotProtectionProviderError
    );
  });

  test('reCAPTCHA Enterprise: executes with the site key and action', async () => {
    const execute = vi.fn().mockResolvedValue('recaptcha-token');
    (window as unknown as TestWindow).grecaptcha = {
      enterprise: {
        ready: (cb: () => void) => {
          cb();
        },
        execute,
      },
    };

    await expect(getBotProtectionToken(recaptcha)).resolves.toBe('recaptcha-token');
    expect(execute).toHaveBeenCalledWith('site key/2', { action: 'login' });
  });

  test('Turnstile: renders one invisible widget, then resets it for every new token', async () => {
    let callback: ((token: string) => void) | undefined;
    let tokenCount = 0;
    const api = {
      render: vi.fn((_container: HTMLElement, options: { callback: (token: string) => void }) => {
        callback = options.callback;
        return 'widget-1';
      }),
      execute: vi.fn(() => {
        tokenCount += 1;
        queueMicrotask(() => callback?.(`turnstile-token-${String(tokenCount)}`));
      }),
      reset: vi.fn(),
    };
    (window as unknown as TestWindow).turnstile = api;

    await expect(getBotProtectionToken(turnstile)).resolves.toBe('turnstile-token-1');
    await expect(getBotProtectionToken(turnstile)).resolves.toBe('turnstile-token-2');

    expect(api.render).toHaveBeenCalledTimes(1);
    expect(api.render.mock.calls[0][1]).toMatchObject({
      sitekey: 'site-key-1',
      action: 'login',
      execution: 'execute',
      appearance: 'interaction-only',
    });
    expect(api.reset).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledTimes(2);
  });

  function turnstileApi() {
    let callback: ((token: string) => void) | undefined;
    let tokenCount = 0;
    const api = {
      render: vi.fn((_container: HTMLElement, options: { callback: (token: string) => void }) => {
        callback = options.callback;
        return `widget-${String(api.render.mock.calls.length)}`;
      }),
      execute: vi.fn(() => {
        tokenCount += 1;
        const token = `turnstile-token-${String(tokenCount)}`;
        // settle later, so that overlapping requests would overwrite each other without the queue
        setTimeout(() => callback?.(token), 0);
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    (window as unknown as TestWindow).turnstile = api;
    return api;
  }

  test('Turnstile: overlapping token requests are served one after the other, and all settle', async () => {
    const api = turnstileApi();

    const tokens = await Promise.all([
      getBotProtectionToken(turnstile),
      getBotProtectionToken(turnstile),
      getBotProtectionToken(turnstile),
    ]);

    expect(tokens).toEqual(['turnstile-token-1', 'turnstile-token-2', 'turnstile-token-3']);
    expect(api.render).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledTimes(3);
  });

  test('a failed token request does not hold up the next one', async () => {
    const api = turnstileApi();
    // reCAPTCHA is not on the page, so this request fails
    const failing = getBotProtectionToken(recaptcha);
    const next = getBotProtectionToken(turnstile);

    await expect(failing).rejects.toThrow('reCAPTCHA Enterprise is not available');
    await expect(next).resolves.toBe('turnstile-token-1');
    expect(api.execute).toHaveBeenCalledTimes(1);
  });

  test('Turnstile: a step with another action gets a widget rendered for that action', async () => {
    const api = turnstileApi();

    await getBotProtectionToken(turnstile);
    await getBotProtectionToken({ ...turnstile, action: 'register' });
    await getBotProtectionToken({ ...turnstile, action: 'register' });

    expect(api.render).toHaveBeenCalledTimes(2);
    expect(api.render.mock.calls[1][1]).toMatchObject({ sitekey: 'site-key-1', action: 'register' });
    expect(api.remove).toHaveBeenCalledWith('widget-1');
    expect(document.querySelectorAll('.bot-protection-widget')).toHaveLength(1);
  });

  test('Turnstile errors reject the token request', async () => {
    let errorCallback: ((code: string) => boolean) | undefined;
    (window as unknown as TestWindow).turnstile = {
      render: (_c: HTMLElement, options: { 'error-callback': (code: string) => boolean }) => {
        errorCallback = options['error-callback'];
        return 'widget-1';
      },
      execute: () => {
        queueMicrotask(() => errorCallback?.('110200'));
      },
      reset: () => undefined,
    };

    await expect(getBotProtectionToken(turnstile)).rejects.toThrow('Turnstile error 110200');
  });

  test('a provider missing after its script loaded rejects the token request', async () => {
    await expect(getBotProtectionToken(turnstile)).rejects.toThrow('Turnstile is not available');
    await expect(getBotProtectionToken(recaptcha)).rejects.toThrow('reCAPTCHA Enterprise is not available');
  });

  type TurnstileOptions = Record<string, (arg?: string) => unknown>;

  /** A Turnstile that never answers by itself: tests call its callbacks. */
  function silentTurnstile() {
    let options: TurnstileOptions = {};
    const api = {
      render: vi.fn((_container: HTMLElement, renderOptions: TurnstileOptions) => {
        options = renderOptions;
        return 'widget-1';
      }),
      execute: vi.fn(),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    (window as unknown as TestWindow).turnstile = api;
    return { api, call: (name: string, arg?: string) => options[name](arg) };
  }

  test('Turnstile: a timed-out challenge and an unsupported browser reject the token request', async () => {
    const { api, call } = silentTurnstile();

    const timedOut = getBotProtectionToken(turnstile);
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
    call('timeout-callback');
    await expect(timedOut).rejects.toThrow('not solved in time');

    const unsupported = getBotProtectionToken(turnstile);
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(2));
    call('unsupported-callback');
    await expect(unsupported).rejects.toThrow('does not support this browser');

    expect(api.render.mock.calls[0][1]).toMatchObject({ 'refresh-expired': 'never', 'refresh-timeout': 'never' });
  });

  test('a provider that does not answer in time fails the request, and the next one gets a token', async () => {
    vi.useFakeTimers();
    try {
      const { api, call } = silentTurnstile();

      const stuck = getBotProtectionToken(turnstile);
      const stuckResult = expect(stuck).rejects.toThrow('No bot-protection token in time');
      const next = getBotProtectionToken(turnstile);
      await vi.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
      await stuckResult;

      await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(2));
      expect(api.reset).toHaveBeenCalledTimes(1);
      call('callback', 'next-token');
      await expect(next).resolves.toBe('next-token');
    } finally {
      vi.useRealTimers();
    }
  });

  test('a script that never loads fails the request in time, and is loaded again for the next one', async () => {
    vi.useFakeTimers();
    try {
      // the first script never calls back, the next one does (as set up in beforeEach)
      const appendChild = vi.spyOn(document.head, 'appendChild').mockImplementationOnce(node => node);
      const execute = vi.fn().mockResolvedValue('recaptcha-token');
      (window as unknown as TestWindow).grecaptcha = {
        enterprise: {
          ready: (cb: () => void) => {
            cb();
          },
          execute,
        },
      };

      const stuck = getBotProtectionToken(recaptcha);
      const stuckResult = expect(stuck).rejects.toThrow('No bot-protection token in time');
      await vi.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
      await stuckResult;
      expect(execute).not.toHaveBeenCalled();

      await expect(getBotProtectionToken(recaptcha)).resolves.toBe('recaptcha-token');
      expect(appendChild).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('Turnstile: an interactive challenge is shown over the page, and the user gets longer to solve it', async () => {
    vi.useFakeTimers();
    try {
      const { api, call } = silentTurnstile();

      const token = getBotProtectionToken(turnstile);
      await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
      const container = document.querySelector<HTMLElement>('.bot-protection-widget')!;
      expect(container.style.position).toBe('fixed');
      expect(container.style.pointerEvents).toBe('none');

      call('before-interactive-callback');
      expect(container.style.pointerEvents).toBe('auto');

      await vi.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);
      call('after-interactive-callback');
      expect(container.style.pointerEvents).toBe('none');
      call('callback', 'solved');

      await expect(token).resolves.toBe('solved');
      expect(TOKEN_TIMEOUT_MS).toBeLessThan(INTERACTIVE_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  test('Turnstile: a challenge takes the focus as a modal dialog, and gives it back once solved', async () => {
    const { api, call } = silentTurnstile();
    const submit = document.createElement('button');
    document.body.appendChild(submit);
    submit.focus();

    try {
      const token = getBotProtectionToken(turnstile);
      await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
      const container = document.querySelector<HTMLElement>('.bot-protection-widget')!;
      expect(container.getAttribute('role')).toBeNull();

      call('before-interactive-callback');
      expect(container.getAttribute('role')).toBe('dialog');
      expect(container.getAttribute('aria-modal')).toBe('true');
      expect(document.activeElement).toBe(container);

      call('after-interactive-callback');
      expect(container.getAttribute('role')).toBeNull();
      expect(container.getAttribute('aria-modal')).toBeNull();
      expect(document.activeElement).toBe(submit);

      call('callback', 'solved');
      await expect(token).resolves.toBe('solved');
    } finally {
      submit.remove();
    }
  });

  describe(getBotProtectionParameters.name, () => {
    test('no bot protection, no parameters', async () => {
      const getToken = vi.fn();

      await expect(getBotProtectionParameters(undefined, getToken)).resolves.toBeUndefined();
      expect(getToken).not.toHaveBeenCalled();
    });

    test('the token goes in the field named by the step', async () => {
      await expect(
        getBotProtectionParameters({ ...turnstile, tokenField: 'custom' }, () => Promise.resolve('tok'))
      ).resolves.toEqual({ custom: 'tok' });
    });

    test('no token while the step says an earlier check still covers its submissions', async () => {
      const getToken = vi.fn(() => Promise.resolve('tok'));
      const step = { metadata: { botProtection: { ...turnstile, tokenOptionalFor: 60 } } };

      markBotProtectionReceived(step);

      await expect(getBotProtectionParameters(step.metadata.botProtection, getToken)).resolves.toBeUndefined();
      expect(getToken).not.toHaveBeenCalled();
    });

    test('a token again once the server rejected a submission of the step', async () => {
      const step = { metadata: { botProtection: { ...turnstile, tokenOptionalFor: 60 } } };
      markBotProtectionReceived(step);

      forgetBotProtectionWindow(step.metadata.botProtection);

      await expect(
        getBotProtectionParameters(step.metadata.botProtection, () => Promise.resolve('tok'))
      ).resolves.toEqual({ _bot_protection_token: 'tok' });
    });

    test('a token once the time the step gave has run out', async () => {
      vi.useFakeTimers();
      try {
        const step = { metadata: { botProtection: { ...turnstile, tokenOptionalFor: 60 } } };
        markBotProtectionReceived(step);

        vi.advanceTimersByTime(60_000);

        await expect(
          getBotProtectionParameters(step.metadata.botProtection, () => Promise.resolve('tok'))
        ).resolves.toEqual({ _bot_protection_token: 'tok' });
      } finally {
        vi.useRealTimers();
      }
    });

    test('a token when the step needs one now, or was not recorded as received', async () => {
      const now = { metadata: { botProtection: { ...turnstile, tokenOptionalFor: 0 } } };
      markBotProtectionReceived(now);
      const unrecorded = { ...turnstile, tokenOptionalFor: 60 };

      await expect(
        getBotProtectionParameters(now.metadata.botProtection, () => Promise.resolve('tok'))
      ).resolves.toEqual({ _bot_protection_token: 'tok' });
      await expect(getBotProtectionParameters(unrecorded, () => Promise.resolve('tok'))).resolves.toEqual({
        _bot_protection_token: 'tok',
      });
    });

    test('when no token can be obtained the request goes without one', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(
        getBotProtectionParameters(turnstile, () => Promise.reject(new Error('blocked')))
      ).resolves.toBeUndefined();
    });

    test('a provider it does not support fails, even while no token is needed, instead of submitting without one', async () => {
      const getToken = vi.fn(() => Promise.resolve('tok'));
      const unsupported = { ...turnstile, provider: 'hcaptcha', tokenOptionalFor: 60 } as unknown as HaapiBotProtection;
      markBotProtectionReceived({ metadata: { botProtection: unsupported } });

      await expect(getBotProtectionParameters(unsupported, getToken)).rejects.toThrow(
        UnsupportedBotProtectionProviderError
      );
      expect(getToken).not.toHaveBeenCalled();
    });
  });
});
