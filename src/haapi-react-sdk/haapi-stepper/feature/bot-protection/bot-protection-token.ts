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

import type { HaapiBotProtection, HaapiBotProtectionProvider } from '../../data-access/types/haapi-step.types';

/**
 * Gets bot-protection tokens from Google reCAPTCHA Enterprise or Cloudflare Turnstile, as asked for by a step's
 * `metadata.botProtection`.
 *
 * Tokens are single use and short-lived, so one is requested for each submission, never in advance, and none while
 * the step's `tokenOptionalFor` has not run out. Tokens are requested one at a time, because the Turnstile widget
 * holds one token at a time. A token that takes longer than `TOKEN_TIMEOUT_MS` (longer while the user solves a
 * Turnstile challenge, which is shown over the page) fails, so that a provider that does not answer holds up nothing.
 */

export const RECAPTCHA_ENTERPRISE: HaapiBotProtectionProvider = 'recaptcha-enterprise';
export const TURNSTILE: HaapiBotProtectionProvider = 'turnstile';

/**
 * A step names a bot-protection provider that this SDK does not support. Unlike a provider that does not answer, this
 * fails every submission the same way, so it is reported as an error instead of submitting without a token.
 */
export class UnsupportedBotProtectionProviderError extends Error {
  constructor(provider: unknown) {
    super(`Unsupported bot-protection provider: ${String(provider)}. A newer HAAPI React SDK may support it.`);
    this.name = 'UnsupportedBotProtectionProviderError';
  }
}

function assertSupportedProvider(botProtection: HaapiBotProtection) {
  const provider: unknown = botProtection.provider;
  if (provider !== RECAPTCHA_ENTERPRISE && provider !== TURNSTILE) {
    throw new UnsupportedBotProtectionProviderError(provider);
  }
}

interface RecaptchaEnterprise {
  ready(callback: () => void): void;
  execute(siteKey: string, options: { action: string }): Promise<string>;
}

interface TurnstileRenderOptions {
  sitekey: string;
  action: string;
  execution: 'execute';
  appearance: 'interaction-only';
  'refresh-expired': 'never';
  'refresh-timeout': 'never';
  callback: (token: string) => void;
  'error-callback': (code: string) => boolean;
  'timeout-callback': () => void;
  'unsupported-callback': () => void;
  'before-interactive-callback': () => void;
  'after-interactive-callback': () => void;
}

interface Turnstile {
  render(container: HTMLElement, options: TurnstileRenderOptions): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

interface BotProtectionWindow {
  grecaptcha?: { enterprise?: RecaptchaEnterprise };
  turnstile?: Turnstile;
}

const ONLOAD_CALLBACK = '__curityHaapiBotProtectionOnload';

/** How long to wait for a token before sending the request without one. */
export const TOKEN_TIMEOUT_MS = 30_000;

/** How long a user has to solve an interactive Turnstile challenge. */
export const INTERACTIVE_TIMEOUT_MS = 300_000;

const loadedScripts = new Map<string, Promise<void>>();

const readyScripts = new Set<string>();

interface Deadline {
  expired: boolean;
  extend(ms: number): void;
}

interface PendingToken {
  resolve: (token: string) => void;
  reject: (error: Error) => void;
  deadline: Deadline;
}

interface TurnstileWidget {
  siteKey: string;
  action: string;
  id: string;
  container: HTMLElement;
  pending: PendingToken | null;
}

let turnstileWidget: TurnstileWidget | null = null;

let tokenQueue: Promise<unknown> = Promise.resolve();

let receivedAt = new WeakMap<HaapiBotProtection, number>();

/**
 * Records when a step was received, which its `tokenOptionalFor` counts from. Steps that were not recorded need a
 * token.
 */
export function markBotProtectionReceived(step: { metadata?: { botProtection?: HaapiBotProtection } } | null) {
  const botProtection = step?.metadata?.botProtection;
  if (botProtection) {
    receivedAt.set(botProtection, Date.now());
  }
}

/**
 * Makes the step's next submissions carry a token, whatever its `tokenOptionalFor` says: to be called when the server
 * rejected a submission of the step for lack of one (for example, because the session that held the earlier check
 * was lost).
 */
export function forgetBotProtectionWindow(botProtection: HaapiBotProtection | undefined) {
  if (botProtection) {
    receivedAt.delete(botProtection);
  }
}

function isTokenOptional(botProtection: HaapiBotProtection): boolean {
  const received = receivedAt.get(botProtection);
  const optionalFor = botProtection.tokenOptionalFor ?? 0;

  return received !== undefined && optionalFor > 0 && Date.now() < received + optionalFor * 1000;
}

export function scriptUrl(botProtection: HaapiBotProtection): string {
  switch (botProtection.provider) {
    case RECAPTCHA_ENTERPRISE:
      return `https://www.google.com/recaptcha/enterprise.js?render=${encodeURIComponent(botProtection.siteKey)}&onload=${ONLOAD_CALLBACK}`;
    case TURNSTILE:
      return `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=${ONLOAD_CALLBACK}`;
    default:
      throw new UnsupportedBotProtectionProviderError(botProtection.provider);
  }
}

function loadScript(url: string): Promise<void> {
  const existing = loadedScripts.get(url);
  if (existing) {
    return existing;
  }

  const loading = new Promise<void>((resolve, reject) => {
    (window as unknown as Record<string, unknown>)[ONLOAD_CALLBACK] = () => {
      readyScripts.add(url);
      resolve();
    };

    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onerror = () => {
      if (loadedScripts.get(url) === loading) {
        loadedScripts.delete(url);
      }
      reject(new Error("The bot-protection provider's script could not be loaded"));
    };
    document.head.appendChild(script);
  });

  loadedScripts.set(url, loading);
  return loading;
}

function recaptchaToken(botProtection: HaapiBotProtection): Promise<string> {
  const enterprise = (window as unknown as BotProtectionWindow).grecaptcha?.enterprise;

  if (!enterprise) {
    return Promise.reject(new Error('reCAPTCHA Enterprise is not available'));
  }

  return new Promise<string>((resolve, reject) => {
    enterprise.ready(() => {
      enterprise.execute(botProtection.siteKey, { action: botProtection.action }).then(resolve, reject);
    });
  });
}

/**
 * The widget's container covers the page, but lets clicks through and shows nothing until the user has to solve a
 * challenge, which would otherwise be easy to miss.
 */
function createTurnstileContainer(): HTMLElement {
  const container = document.createElement('div');
  container.className = 'bot-protection-widget';
  Object.assign(container.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483647',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
  });
  document.body.appendChild(container);
  return container;
}

let focusBeforeChallenge: HTMLElement | null = null;

/**
 * Shows or hides the challenge over the page. While it shows, the container is a modal dialog and has the focus, so
 * that keyboard and screen-reader users learn that something waits for them; the focus goes back when it hides.
 */
function showChallenge(show: boolean) {
  const container = turnstileWidget?.container;
  if (!container) {
    return;
  }

  const shown = container.getAttribute('role') === 'dialog';
  container.style.pointerEvents = show ? 'auto' : 'none';
  container.style.background = show ? 'rgba(0, 0, 0, 0.4)' : '';

  if (show && !shown) {
    focusBeforeChallenge = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    container.setAttribute('role', 'dialog');
    container.setAttribute('aria-modal', 'true');
    container.tabIndex = -1;
    // the widget's iframe is named by the provider; the container is the fallback
    (container.querySelector('iframe') ?? container).focus();
  } else if (!show && shown) {
    container.removeAttribute('role');
    container.removeAttribute('aria-modal');
    container.removeAttribute('tabindex');
    const active = document.activeElement;
    if ((!active || active === document.body || container.contains(active)) && focusBeforeChallenge?.isConnected) {
      focusBeforeChallenge.focus();
    }
    focusBeforeChallenge = null;
  }
}

function settleTurnstile(error: Error | null, token?: string) {
  const pending = turnstileWidget?.pending;
  if (turnstileWidget) {
    turnstileWidget.pending = null;
  }
  showChallenge(false);
  if (error) {
    pending?.reject(error);
  } else {
    pending?.resolve(token ?? '');
  }
}

function turnstileToken(botProtection: HaapiBotProtection, deadline: Deadline): Promise<string> {
  const turnstile = (window as unknown as BotProtectionWindow).turnstile;

  if (!turnstile) {
    return Promise.reject(new Error('Turnstile is not available'));
  }

  return new Promise<string>((resolve, reject) => {
    // the action is fixed when the widget is rendered, so a step with another action needs another widget
    if (turnstileWidget?.siteKey !== botProtection.siteKey || turnstileWidget.action !== botProtection.action) {
      if (turnstileWidget) {
        turnstile.remove(turnstileWidget.id);
        turnstileWidget.container.remove();
      }

      const container = createTurnstileContainer();

      // invisible unless the provider decides the user must interact (managed mode)
      const id = turnstile.render(container, {
        sitekey: botProtection.siteKey,
        action: botProtection.action,
        execution: 'execute',
        appearance: 'interaction-only',
        // the widget is reset before each token, and a timed-out challenge fails the request
        'refresh-expired': 'never',
        'refresh-timeout': 'never',
        callback: token => settleTurnstile(null, token),
        'error-callback': code => {
          settleTurnstile(new Error(`Turnstile error ${code}`));
          return true;
        },
        'timeout-callback': () => settleTurnstile(new Error('The Turnstile challenge was not solved in time')),
        'unsupported-callback': () => settleTurnstile(new Error('Turnstile does not support this browser')),
        'before-interactive-callback': () => {
          turnstileWidget?.pending?.deadline.extend(INTERACTIVE_TIMEOUT_MS);
          showChallenge(true);
        },
        'after-interactive-callback': () => showChallenge(false),
      });
      turnstileWidget = { siteKey: botProtection.siteKey, action: botProtection.action, id, container, pending: null };
    } else {
      // a widget holds one token at a time and tokens are single use
      turnstile.reset(turnstileWidget.id);
    }

    turnstileWidget.pending = { resolve, reject, deadline };
    turnstile.execute(turnstileWidget.id);
  });
}

/**
 * Gets a fresh token for the given step's bot protection, once all the tokens asked for before it are settled:
 * resetting the shared Turnstile widget while a token is pending would leave that request waiting forever.
 */
export function getBotProtectionToken(botProtection: HaapiBotProtection): Promise<string> {
  const token = tokenQueue.then(() =>
    withDeadline(botProtection, async deadline => {
      await loadScript(scriptUrl(botProtection));

      if (deadline.expired) {
        // the queue has moved on: this request must not take the widget from the next one
        throw new Error('No bot-protection token in time');
      }

      return botProtection.provider === TURNSTILE
        ? turnstileToken(botProtection, deadline)
        : recaptchaToken(botProtection);
    })
  );

  tokenQueue = token.catch(() => undefined);

  return token;
}

/**
 * Rejects when the token takes longer than `TOKEN_TIMEOUT_MS` (extended while the user solves a challenge), so that a
 * provider that never answers cannot hold up this request, nor every request queued after it.
 */
function withDeadline(
  botProtection: HaapiBotProtection,
  getTokenBefore: (deadline: Deadline) => Promise<string>
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline: Deadline = {
      expired: false,
      extend(ms: number) {
        clearTimeout(timer);
        timer = setTimeout(expire, ms);
      },
    };

    function expire() {
      deadline.expired = true;
      const url = scriptUrl(botProtection);
      if (!readyScripts.has(url)) {
        // try loading it again next time
        loadedScripts.delete(url);
      }
      // also releases the widget for the next token
      settleTurnstile(new Error('No answer from the bot-protection provider in time'));
      reject(new Error('No bot-protection token in time'));
    }

    deadline.extend(TOKEN_TIMEOUT_MS);

    getTokenBefore(deadline).then(
      token => {
        clearTimeout(timer);
        resolve(token);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

/**
 * Returns the extra form parameters that carry a bot-protection token, or `undefined` when the step has no bot
 * protection. When no token can be obtained (the provider's script is blocked, the provider does not answer in time,
 * the user does not solve a challenge), the request is sent without one: the server then responds with the
 * `bot-protection-failed` problem, which the user can recover from by submitting again. A provider this SDK does not
 * support would fail every time, so it throws `UnsupportedBotProtectionProviderError` instead.
 */
export async function getBotProtectionParameters(
  botProtection: HaapiBotProtection | undefined,
  getToken: (botProtection: HaapiBotProtection) => Promise<string> = getBotProtectionToken
): Promise<Record<string, string> | undefined> {
  if (!botProtection) {
    return undefined;
  }

  assertSupportedProvider(botProtection);

  if (isTokenOptional(botProtection)) {
    return undefined;
  }

  try {
    return { [botProtection.tokenField]: await getToken(botProtection) };
  } catch (error) {
    console.warn('Bot protection: could not get a token, submitting without one:', error);
    return undefined;
  }
}

/** For tests only. */
export function resetBotProtectionState() {
  loadedScripts.clear();
  readyScripts.clear();
  turnstileWidget = null;
  focusBeforeChallenge = null;
  tokenQueue = Promise.resolve();
  receivedAt = new WeakMap();
}
