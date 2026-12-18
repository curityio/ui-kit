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
// the script's source, run in each test as the browser runs it
import SCRIPT from './bot-protection.js?raw';

const TOKEN_FIELD = '_bot_protection_token';
const TOKEN_HEADER = 'X-Bot-Protection-Token';
const WINDOW_HEADER = 'X-Bot-Protection-Token-Optional-For';
const AUTHENTICATOR_PATH = '/authn/authenticate/html1';
const TOKEN_TIMEOUT_MS = 30000;

describe('bot-protection.js', () => {
  let originals;
  let addedListeners;
  let submissions;
  let nativeSubmit;
  let xhrs;
  let nativeFetch;
  let fetchResponseHeaders;
  let turnstile;

  /** A fake Turnstile API that answers every execute() with a new token, unless told not to answer. */
  function fakeTurnstile() {
    let options = {};
    let count = 0;
    const fake = {
      answers: true,
      api: {
        render: vi.fn((container, renderOptions) => {
          options = renderOptions;
          return 'widget-1';
        }),
        execute: vi.fn(() => {
          if (fake.answers) {
            queueMicrotask(() => options.callback(`token-${++count}`));
          }
        }),
        reset: vi.fn(),
        remove: vi.fn(),
      },
      call: (name, argument) => options[name](argument),
    };
    return fake;
  }

  /** Records the listeners the script adds, so that each test starts without the previous one's. */
  function recordListeners(target) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => {
      addedListeners.push([target, args]);
      return add(...args);
    });
  }

  /** Loads the script into the page, as fragments/bot-protection.vm does. */
  function load(config = {}) {
    const element = document.createElement('script');
    element.type = 'application/json';
    element.id = 'bot-protection-config';
    element.textContent = JSON.stringify({
      provider: 'turnstile',
      siteKey: '1x00000000000000000000AA',
      action: 'login',
      tokenField: TOKEN_FIELD,
      tokenHeader: TOKEN_HEADER,
      scriptUrl: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
      paths: [AUTHENTICATOR_PATH],
      tokenOptionalFor: 0,
      ...config,
    });
    document.head.append(element);
    new Function(SCRIPT)();
  }

  function form({ method = 'post', action = AUTHENTICATOR_PATH } = {}) {
    const element = document.createElement('form');
    element.setAttribute('method', method);
    element.setAttribute('action', action);
    element.innerHTML = '<input name="username" value="alice"><button type="submit" name="go" value="1">Go</button>';
    document.body.append(element);
    return element;
  }

  function tokenIn(element) {
    return element.querySelector(`input[name="${TOKEN_FIELD}"]`)?.value;
  }

  function pageShowFromCache() {
    const event = new Event('pageshow');
    Object.defineProperty(event, 'persisted', { value: true });
    window.dispatchEvent(event);
  }

  beforeEach(() => {
    originals = {
      submit: HTMLFormElement.prototype.submit,
      XMLHttpRequest: globalThis.XMLHttpRequest,
      fetch: window.fetch,
    };
    addedListeners = [];
    submissions = [];
    xhrs = [];
    fetchResponseHeaders = {};
    recordListeners(document);
    recordListeners(window);

    // what the browser would send: a submission that no handler cancelled, and form.submit()
    document.addEventListener('submit', event => {
      if (!event.defaultPrevented) {
        submissions.push({ form: event.target, token: tokenIn(event.target) });
      }
      // jsdom cannot navigate
      event.preventDefault();
    });
    nativeSubmit = vi.fn(function () {
      submissions.push({ form: this, token: tokenIn(this) });
    });
    HTMLFormElement.prototype.submit = nativeSubmit;

    globalThis.XMLHttpRequest = class FakeXMLHttpRequest {
      constructor() {
        this.requestHeaders = {};
        this.responseHeaders = {};
        this.listeners = [];
        this.readyState = 0;
        this.sent = false;
      }
      open(method, url, async) {
        this.method = method;
        this.url = url;
        this.async = arguments.length < 3 || !!async;
        this.readyState = 1;
      }
      setRequestHeader(name, value) {
        this.requestHeaders[name] = value;
      }
      send(body) {
        this.body = body;
        this.sent = true;
        xhrs.push(this);
      }
      addEventListener(type, listener) {
        this.listeners.push(listener);
      }
      removeEventListener(type, listener) {
        this.listeners = this.listeners.filter(l => l !== listener);
      }
      getResponseHeader(name) {
        return this.responseHeaders[name] ?? null;
      }
      respond(headers = {}) {
        this.responseHeaders = headers;
        for (const state of [2, 3, 4]) {
          this.readyState = state;
          [...this.listeners].forEach(listener => listener());
        }
      }
    };

    nativeFetch = vi.fn(async () => new Response('{}', { headers: fetchResponseHeaders }));
    window.fetch = nativeFetch;

    // the provider's script is not loaded: its onload callback is called instead
    const appendChild = document.head.appendChild.bind(document.head);
    vi.spyOn(document.head, 'appendChild').mockImplementation(node => {
      if (node instanceof HTMLScriptElement && node.src) {
        const onload = new URL(node.src).searchParams.get('onload');
        queueMicrotask(() => window[onload]());
        return node;
      }
      return appendChild(node);
    });

    turnstile = fakeTurnstile();
    window.turnstile = turnstile.api;
  });

  afterEach(() => {
    for (const [target, args] of addedListeners) {
      target.removeEventListener(...args);
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    HTMLFormElement.prototype.submit = originals.submit;
    globalThis.XMLHttpRequest = originals.XMLHttpRequest;
    window.fetch = originals.fetch;
    delete window.turnstile;
    delete window.__curityBotProtectionOnload;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  describe('forms', () => {
    test('a form posted to the authenticator waits for a token, then goes with it', async () => {
      load();
      const element = form();

      element.querySelector('button').click();
      expect(submissions).toHaveLength(0);

      await vi.waitFor(() => expect(submissions).toHaveLength(1));
      expect(submissions[0]).toEqual({ form: element, token: 'token-1' });
      expect(turnstile.api.execute).toHaveBeenCalledTimes(1);
    });

    test("the page's own submit handlers run once there is a token", async () => {
      load();
      const element = form();
      const seenTokens = [];
      element.addEventListener('submit', () => seenTokens.push(tokenIn(element)));

      element.querySelector('button').click();

      await vi.waitFor(() => expect(submissions).toHaveLength(1));
      expect(seenTokens).toEqual(['token-1']);
    });

    test("form.submit() from the page's own submit handler goes with the same token (as otp-input.vm does)", async () => {
      load();
      const element = form();
      element.addEventListener('submit', event => {
        event.preventDefault();
        element.submit();
      });

      element.querySelector('button').click();

      await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledTimes(1));
      expect(submissions).toEqual([{ form: element, token: 'token-1' }]);
      expect(turnstile.api.execute).toHaveBeenCalledTimes(1);
    });

    test('form.submit() called by the page on its own gets a token first', async () => {
      load();
      const element = form();

      element.submit();
      expect(nativeSubmit).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(nativeSubmit).toHaveBeenCalledTimes(1));
      expect(submissions).toEqual([{ form: element, token: 'token-1' }]);
    });

    test('a later independent submission gets a new token', async () => {
      load();
      const element = form();

      element.submit();
      await vi.waitFor(() => expect(submissions).toHaveLength(1));
      element.submit();
      await vi.waitFor(() => expect(submissions).toHaveLength(2));

      expect(submissions.map(s => s.token)).toEqual(['token-1', 'token-2']);
      expect(turnstile.api.reset).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['a GET form', { method: 'get' }],
      ['a form posted outside the authenticator', { action: '/authn/authenticate/other' }],
      ['a form posted to a path that only starts like the authenticator', { action: `${AUTHENTICATOR_PATH}-2` }],
      ['a form posted to another site', { action: `https://other.example${AUTHENTICATOR_PATH}` }],
    ])('%s is not held', (_, options) => {
      load();
      const element = form(options);

      element.querySelector('button').click();
      element.submit();

      expect(submissions).toEqual([
        { form: element, token: undefined },
        { form: element, token: undefined },
      ]);
      expect(turnstile.api.render).not.toHaveBeenCalled();
    });

    test('a second submission while waiting for a token is dropped', async () => {
      turnstile.answers = false;
      load();
      const element = form();

      element.querySelector('button').click();
      await vi.waitFor(() => expect(turnstile.api.execute).toHaveBeenCalledTimes(1));
      element.querySelector('button').click();
      element.submit();
      turnstile.call('callback', 'the-token');

      await vi.waitFor(() => expect(submissions).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(submissions).toEqual([{ form: element, token: 'the-token' }]);
      expect(turnstile.api.execute).toHaveBeenCalledTimes(1);
    });

    test('no token while an earlier check covers the page, but again after a return from the back/forward cache', async () => {
      load({ tokenOptionalFor: 120 });
      const element = form();

      element.querySelector('button').click();
      expect(submissions).toEqual([{ form: element, token: undefined }]);

      pageShowFromCache();
      element.querySelector('button').click();

      await vi.waitFor(() => expect(submissions).toHaveLength(2));
      expect(submissions[1].token).toBe('token-1');
    });

    test('a spent token is removed when the page comes back from the back/forward cache', async () => {
      load();
      const element = form();
      element.submit();
      await vi.waitFor(() => expect(tokenIn(element)).toBe('token-1'));

      pageShowFromCache();

      expect(tokenIn(element)).toBeUndefined();
    });
  });

  describe('script requests', () => {
    test('an XMLHttpRequest POST to the authenticator waits for a token, which goes in a header', async () => {
      load();
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${AUTHENTICATOR_PATH}/poll`);

      xhr.send('a=b');
      expect(xhr.sent).toBe(false);

      await vi.waitFor(() => expect(xhr.sent).toBe(true));
      expect(xhr.requestHeaders).toEqual({ [TOKEN_HEADER]: 'token-1' });
      expect(xhr.body).toBe('a=b');
    });

    test.each([
      ['a synchronous request', xhr => xhr.open('POST', AUTHENTICATOR_PATH, false)],
      ['a synchronous request opened with async undefined', xhr => xhr.open('POST', AUTHENTICATOR_PATH, undefined)],
      ['a GET', xhr => xhr.open('GET', AUTHENTICATOR_PATH)],
      ['a request outside the authenticator', xhr => xhr.open('POST', '/authn/authenticate/other')],
      ['a request to another site', xhr => xhr.open('POST', `https://other.example${AUTHENTICATOR_PATH}`)],
    ])('%s is sent as it is', (_, open) => {
      load();
      const xhr = new XMLHttpRequest();
      open(xhr);

      xhr.send();

      expect(xhr.sent).toBe(true);
      expect(xhr.requestHeaders).toEqual({});
      expect(turnstile.api.render).not.toHaveBeenCalled();
    });

    test('a fetch with a Request keeps its headers and body, and gets the token header', async () => {
      load();
      const request = new Request(`${location.origin}${AUTHENTICATOR_PATH}`, {
        method: 'POST',
        headers: { 'X-Custom': 'kept' },
        body: 'a=b',
      });

      await fetch(request);

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      const [input, init] = nativeFetch.mock.calls[0];
      expect(input).toBe(request);
      expect(init.headers.get('X-Custom')).toBe('kept');
      expect(init.headers.get(TOKEN_HEADER)).toBe('token-1');
      expect(await input.text()).toBe('a=b');
    });

    test('a fetch with a Headers instance keeps it and its body, and gets the token header', async () => {
      load();

      await fetch(AUTHENTICATOR_PATH, { method: 'post', headers: new Headers({ 'X-Custom': 'kept' }), body: 'a=b' });

      const [input, init] = nativeFetch.mock.calls[0];
      expect(input).toBe(AUTHENTICATOR_PATH);
      expect(init.method).toBe('post');
      expect(init.body).toBe('a=b');
      expect(init.headers.get('X-Custom')).toBe('kept');
      expect(init.headers.get(TOKEN_HEADER)).toBe('token-1');
    });

    test.each([
      ['a GET', [AUTHENTICATOR_PATH]],
      ['a request to another site', [`https://other.example${AUTHENTICATOR_PATH}`, { method: 'POST' }]],
    ])('%s fetch is sent as it is', async (_, args) => {
      load();

      await fetch(...args);

      expect(nativeFetch.mock.calls[0]).toEqual(args);
      expect(turnstile.api.render).not.toHaveBeenCalled();
    });

    test('a token is asked for again when a response says the window has run out', async () => {
      load();
      fetchResponseHeaders[WINDOW_HEADER] = '0';

      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });
      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });

      expect(turnstile.api.execute).toHaveBeenCalledTimes(2);
    });

    test('a response that renews the window spares a poller further tokens (XMLHttpRequest)', async () => {
      load();
      const first = new XMLHttpRequest();
      first.open('POST', AUTHENTICATOR_PATH);
      first.send();
      await vi.waitFor(() => expect(first.sent).toBe(true));

      first.respond({ [WINDOW_HEADER]: '240' });
      const second = new XMLHttpRequest();
      second.open('POST', AUTHENTICATOR_PATH);
      second.send();

      expect(second.sent).toBe(true);
      expect(second.requestHeaders).toEqual({});
      expect(turnstile.api.execute).toHaveBeenCalledTimes(1);
    });

    test('a response that renews the window spares a poller further tokens (fetch)', async () => {
      load();
      fetchResponseHeaders[WINDOW_HEADER] = '240';

      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });
      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });

      expect(turnstile.api.execute).toHaveBeenCalledTimes(1);
      expect(nativeFetch.mock.calls[1][1]).toEqual({ method: 'POST' });
    });

    test('once the renewed window runs out, requests need a token again', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      load();
      fetchResponseHeaders[WINDOW_HEADER] = '240';
      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });

      vi.setSystemTime(Date.now() + 240_000);
      delete fetchResponseHeaders[WINDOW_HEADER];
      await fetch(AUTHENTICATOR_PATH, { method: 'POST' });

      expect(turnstile.api.execute).toHaveBeenCalledTimes(2);
    });
  });

  describe('the provider', () => {
    test('a provider that does not answer lets the request go without a token, and holds up nothing after it', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      turnstile.answers = false;
      load();
      const element = form();

      element.submit();
      await vi.advanceTimersByTimeAsync(TOKEN_TIMEOUT_MS);

      expect(submissions).toEqual([{ form: element, token: '' }]);
      expect(console.warn).toHaveBeenCalled();

      turnstile.answers = true;
      element.submit();
      await vi.advanceTimersByTimeAsync(0);

      expect(submissions[1].token).toBe('token-1');
    });

    test('a Turnstile challenge shows over the page as a modal dialog with the focus, and gives the focus back', async () => {
      turnstile.answers = false;
      load();
      const element = form();
      const button = element.querySelector('button');
      button.focus();

      button.click();
      await vi.waitFor(() => expect(turnstile.api.execute).toHaveBeenCalledTimes(1));
      const container = document.querySelector('.bot-protection-widget');
      expect(container.style.position).toBe('fixed');
      expect(container.getAttribute('role')).toBeNull();

      turnstile.call('before-interactive-callback');
      expect(container.getAttribute('role')).toBe('dialog');
      expect(container.getAttribute('aria-modal')).toBe('true');
      expect(container.style.pointerEvents).toBe('auto');
      expect(document.activeElement).toBe(container);

      turnstile.call('after-interactive-callback');
      expect(container.getAttribute('role')).toBeNull();
      expect(container.style.pointerEvents).toBe('none');
      expect(document.activeElement).toBe(button);

      turnstile.call('callback', 'solved');
      await vi.waitFor(() => expect(submissions).toEqual([{ form: element, token: 'solved' }]));
    });

    test('reCAPTCHA Enterprise is asked for a token with the site key and action', async () => {
      const execute = vi.fn(async () => 'recaptcha-token');
      window.grecaptcha = { enterprise: { ready: callback => callback(), execute } };
      try {
        load({ provider: 'recaptcha-enterprise', siteKey: 'site-key' });
        const element = form();

        element.submit();

        await vi.waitFor(() => expect(submissions).toEqual([{ form: element, token: 'recaptcha-token' }]));
        expect(execute).toHaveBeenCalledWith('site-key', { action: 'login' });
      } finally {
        delete window.grecaptcha;
      }
    });
  });
});
