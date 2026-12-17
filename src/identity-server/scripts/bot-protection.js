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

/**
 * Bot protection for authenticator pages (IS-12295).
 *
 * Loaded by fragments/bot-protection.vm on pages of an authenticator with bot protection enabled. Whenever a form is
 * posted to one of the authenticator's endpoints, it gets a fresh token from the provider (Google reCAPTCHA
 * Enterprise or Cloudflare Turnstile) and sends it in a hidden field, so templates need no changes. Requests that
 * scripts make (XMLHttpRequest, also used by jQuery's $.ajax, and fetch) get the token in a header instead.
 *
 * Tokens are single use and short-lived, so one is requested at submit time, never on page load. While an earlier
 * check in the session still covers requests (config.tokenOptionalFor seconds after the page was rendered), none is
 * requested at all. Tokens are requested one at a time, because the provider's widget holds one token at a time.
 *
 * Forms are submitted in two ways, and both are handled:
 * - by the user (or requestSubmit()), which fires a "submit" event, caught here in the capture phase;
 * - by form.submit() (also used by jQuery's .submit()), which fires no event, so HTMLFormElement.prototype.submit
 *   is wrapped.
 *
 * If no token can be obtained (for example, the provider's script is blocked), the form is submitted without one and
 * the server responds with its bot-protection error.
 */
(function () {
    "use strict";

    var configElement = document.getElementById("bot-protection-config");

    if (!configElement || typeof HTMLFormElement === "undefined") {
        return;
    }

    var config;

    try {
        config = JSON.parse(configElement.textContent);
    } catch (e) {
        console.warn("Bot protection: invalid configuration", e);
        return;
    }

    var ONLOAD_CALLBACK = "__curityBotProtectionOnload";
    var UNCHECKED_METHODS = ["GET", "HEAD", "OPTIONS"];
    var nativeSubmit = HTMLFormElement.prototype.submit;
    var nativeRequestSubmit = HTMLFormElement.prototype.requestSubmit;
    var providerLoaded = null;
    var turnstileWidgetId = null;
    var pendingTurnstile = null;
    var tokenQueue = Promise.resolve();
    // until then, an earlier check in the session covers the requests of this page
    var tokenOptionalUntil = Date.now() + Math.max(0, Number(config.tokenOptionalFor) || 0) * 1000;

    function loadProvider() {
        if (providerLoaded) {
            return providerLoaded;
        }

        providerLoaded = new Promise(function (resolve, reject) {
            window[ONLOAD_CALLBACK] = resolve;

            var script = document.createElement("script");
            script.src = config.scriptUrl + (config.scriptUrl.indexOf("?") >= 0 ? "&" : "?") + "onload=" + ONLOAD_CALLBACK;
            script.async = true;
            script.onerror = function () {
                providerLoaded = null;
                reject(new Error("the provider's script could not be loaded"));
            };
            document.head.appendChild(script);
        });

        return providerLoaded;
    }

    function recaptchaToken() {
        return new Promise(function (resolve, reject) {
            var enterprise = window.grecaptcha && window.grecaptcha.enterprise;

            if (!enterprise) {
                reject(new Error("reCAPTCHA Enterprise is not available"));
                return;
            }

            enterprise.ready(function () {
                enterprise.execute(config.siteKey, {action: config.action}).then(resolve, reject);
            });
        });
    }

    function settleTurnstile(error, token) {
        var pending = pendingTurnstile;
        pendingTurnstile = null;

        if (pending) {
            if (error) {
                pending.reject(error);
            } else {
                pending.resolve(token);
            }
        }
    }

    function turnstileToken() {
        return new Promise(function (resolve, reject) {
            var turnstile = window.turnstile;

            if (!turnstile) {
                reject(new Error("Turnstile is not available"));
                return;
            }

            pendingTurnstile = {resolve: resolve, reject: reject};

            if (turnstileWidgetId === null) {
                var container = document.createElement("div");
                container.className = "bot-protection-widget";
                document.body.appendChild(container);

                // invisible unless the provider decides the user must interact (managed mode)
                turnstileWidgetId = turnstile.render(container, {
                    sitekey: config.siteKey,
                    action: config.action,
                    execution: "execute",
                    appearance: "interaction-only",
                    callback: function (token) {
                        settleTurnstile(null, token);
                    },
                    "error-callback": function (code) {
                        settleTurnstile(new Error("Turnstile error " + code));
                        return true;
                    },
                    "expired-callback": function () {
                        turnstile.reset(turnstileWidgetId);
                    }
                });
            } else {
                // a widget holds one token at a time and tokens are single use
                turnstile.reset(turnstileWidgetId);
            }

            turnstile.execute(turnstileWidgetId);
        });
    }

    /**
     * Gets a token once all the tokens asked for before it are settled: the Turnstile widget is shared, and resetting
     * it while a token is pending would leave that request waiting forever.
     */
    function getToken() {
        var token = tokenQueue.then(function () {
            return loadProvider().then(function () {
                return config.provider === "turnstile" ? turnstileToken() : recaptchaToken();
            });
        });

        tokenQueue = token.then(noop, noop);

        return token;
    }

    function noop() {
    }

    /**
     * Resolves to a token, or to "" when none can be obtained: the request then goes without one, and the server
     * responds with its bot-protection error.
     */
    function getTokenOrEmpty() {
        return getToken().then(null, function (error) {
            console.warn("Bot protection: could not get a token, sending the request without one:", error);
            return "";
        });
    }

    function requestNeedsToken(method, target) {
        if (UNCHECKED_METHODS.indexOf(String(method || "GET").toUpperCase()) >= 0 || Date.now() < tokenOptionalUntil) {
            return false;
        }

        var url;

        try {
            url = new URL(target, window.location.href);
        } catch (e) {
            return false;
        }

        if (url.origin !== window.location.origin) {
            return false;
        }

        return config.paths.some(function (path) {
            return url.pathname === path || url.pathname.indexOf(path + "/") === 0;
        });
    }

    function needsToken(form, submitter) {
        var method = (submitter && submitter.getAttribute("formmethod")) || form.getAttribute("method") || "get";

        if (method.toLowerCase() !== "post") {
            return false;
        }

        // not form.action: an input named "action" shadows that property
        var action = (submitter && submitter.getAttribute("formaction")) || form.getAttribute("action") || "";

        return requestNeedsToken(method, action);
    }

    function setToken(form, token) {
        var field = form.querySelector('input[type="hidden"][name="' + config.tokenField + '"]');

        if (!field) {
            field = document.createElement("input");
            field.type = "hidden";
            field.name = config.tokenField;
            form.appendChild(field);
        }

        field.value = token || "";
    }

    function withToken(form, then) {
        if (form.__botProtectionBusy) {
            return;
        }

        form.__botProtectionBusy = true;

        getTokenOrEmpty().then(function (token) {
            setToken(form, token);
            form.__botProtectionBusy = false;
            then();
        });
    }

    document.addEventListener("submit", function (event) {
        var form = event.target;

        if (!(form instanceof HTMLFormElement) || !needsToken(form, event.submitter)) {
            return;
        }

        if (form.__botProtectionPassThrough) {
            // the second round, with the token set: let the page's own handlers and the browser proceed
            form.__botProtectionPassThrough = false;
            return;
        }

        // hold the submission (and the page's own handlers) until there is a token
        event.preventDefault();
        event.stopImmediatePropagation();

        var submitter = event.submitter;

        withToken(form, function () {
            if (nativeRequestSubmit) {
                // requestSubmit fires the submit event synchronously; the flag must not outlive this call, or a
                // later submission (e.g. after failed constraint validation) would go out without a token
                // the page's own submit handler may call form.submit() while this runs (fragments/otp-input.vm does):
                // that submission carries the token just set, so it must not ask for another one
                form.__botProtectionPassThrough = true;
                form.__botProtectionHasToken = true;
                try {
                    nativeRequestSubmit.call(form, submitter && submitter.form === form ? submitter : undefined);
                } finally {
                    form.__botProtectionPassThrough = false;
                    form.__botProtectionHasToken = false;
                }
            } else {
                if (submitter && submitter.name) {
                    var submitterField = document.createElement("input");
                    submitterField.type = "hidden";
                    submitterField.name = submitter.name;
                    submitterField.value = submitter.value;
                    form.appendChild(submitterField);
                }
                nativeSubmit.call(form);
            }
        });
    }, true);

    HTMLFormElement.prototype.submit = function () {
        var form = this;

        if (form.__botProtectionHasToken || !needsToken(form)) {
            nativeSubmit.call(form);
            return;
        }

        withToken(form, function () {
            nativeSubmit.call(form);
        });
    };

    // XMLHttpRequest (and so jQuery's $.ajax): the token goes in a header, set just before the request is sent.
    // Synchronous requests cannot wait for a token and are sent as they are.
    if (typeof XMLHttpRequest !== "undefined") {
        var nativeOpen = XMLHttpRequest.prototype.open;
        var nativeSend = XMLHttpRequest.prototype.send;

        XMLHttpRequest.prototype.open = function (method, url, async) {
            this.__botProtectionRequest = {
                method: method,
                url: String(url),
                async: arguments.length < 3 || async !== false
            };
            return nativeOpen.apply(this, arguments);
        };

        XMLHttpRequest.prototype.send = function () {
            var xhr = this;
            var args = arguments;
            var request = xhr.__botProtectionRequest;

            if (!request || !request.async || !requestNeedsToken(request.method, request.url)) {
                return nativeSend.apply(xhr, args);
            }

            getTokenOrEmpty().then(function (token) {
                try {
                    if (token) {
                        xhr.setRequestHeader(config.tokenHeader, token);
                    }
                    nativeSend.apply(xhr, args);
                } catch (e) {
                    // aborted while waiting for the token
                    console.warn("Bot protection: the request could not be sent:", e);
                }
            });
        };
    }

    if (typeof window.fetch === "function") {
        var nativeFetch = window.fetch;

        window.fetch = function (input, init) {
            var isRequest = typeof Request !== "undefined" && input instanceof Request;
            var method = (init && init.method) || (isRequest ? input.method : "GET");
            var url = isRequest ? input.url : String(input);
            var self = this;

            if (!requestNeedsToken(method, url)) {
                return nativeFetch.apply(self, arguments);
            }

            return getTokenOrEmpty().then(function (token) {
                if (!token) {
                    return nativeFetch.call(self, input, init);
                }

                var headers = new Headers((init && init.headers) || (isRequest ? input.headers : undefined));
                headers.set(config.tokenHeader, token);

                return nativeFetch.call(self, input, Object.assign({}, init, {headers: headers}));
            });
        };
    }

    // a page restored from the back/forward cache must not reuse a spent token, nor trust its old verified window
    window.addEventListener("pageshow", function (event) {
        if (event.persisted) {
            tokenOptionalUntil = 0;

            var fields = document.querySelectorAll('input[name="' + config.tokenField + '"]');

            for (var i = 0; i < fields.length; i++) {
                fields[i].parentNode.removeChild(fields[i]);
            }

            var forms = document.forms;

            for (var j = 0; j < forms.length; j++) {
                forms[j].__botProtectionBusy = false;
                forms[j].__botProtectionPassThrough = false;
                forms[j].__botProtectionHasToken = false;
            }
        }
    });
})();
