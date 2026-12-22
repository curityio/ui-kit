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
 * Bot protection for authenticator pages.
 *
 * Loaded by fragments/bot-protection.vm on pages of an authenticator with bot protection enabled. Whenever a form is
 * posted to one of the authenticator's endpoints, it gets a fresh token from the provider (Google reCAPTCHA
 * Enterprise or Cloudflare Turnstile) and sends it in a hidden field, so templates need no changes. Requests that
 * scripts make (XMLHttpRequest, also used by jQuery's $.ajax, and fetch) get the token in a header instead.
 *
 * Tokens are single use and short-lived, so one is requested at submit time, never on page load. While an earlier
 * check in the session still covers requests (config.tokenOptionalFor seconds after the page was rendered), none is
 * requested at all. Responses to script requests tell how long that still is (WINDOW_HEADER), so a script that keeps
 * sending requests, like a poller, needs a token only when the window has run out, and not for every request after.
 * Tokens are requested one at a time, because the provider's widget holds one token at a time.
 *
 * Forms are submitted in two ways, and both are handled:
 * - by the user (or requestSubmit()), which fires a "submit" event, caught here in the capture phase;
 * - by form.submit() (also used by jQuery's .submit()), which fires no event, so HTMLFormElement.prototype.submit
 *   is wrapped.
 *
 * If no token can be obtained (for example, the provider's script is blocked, or the provider does not answer within
 * TOKEN_TIMEOUT_MS), the form is submitted without one and the server responds with its bot-protection error.
 *
 * When Turnstile decides that the user must solve a challenge, its widget is shown over the page, as a modal dialog
 * that has the focus.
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
    // for how many more seconds requests need no token, sent by the server on requests that passed the check
    var WINDOW_HEADER = "X-Bot-Protection-Token-Optional-For";
    // how long to wait for a token before sending the request without one
    var TOKEN_TIMEOUT_MS = 30000;
    // how long a user has to solve an interactive challenge
    var INTERACTIVE_TIMEOUT_MS = 300000;
    var nativeSubmit = HTMLFormElement.prototype.submit;
    var nativeRequestSubmit = HTMLFormElement.prototype.requestSubmit;
    var providerLoaded = null;
    var providerReady = false;
    var turnstileWidgetId = null;
    var pendingTurnstile = null;
    var turnstileContainer = null;
    var focusBeforeChallenge = null;
    var tokenQueue = Promise.resolve();
    var protectedPaths = (config.paths || []).map(normalizePath);
    // until then, an earlier check in the session covers the requests of this page
    var tokenOptionalUntil = Date.now() + Math.max(0, Number(config.tokenOptionalFor) || 0) * 1000;

    // compares paths as the browser sends them, percent-encoded
    function normalizePath(path) {
        try {
            return new URL(path, window.location.origin).pathname;
        } catch (e) {
            return String(path);
        }
    }

    function loadProvider() {
        if (providerLoaded) {
            return providerLoaded;
        }

        var loading = new Promise(function (resolve, reject) {
            window[ONLOAD_CALLBACK] = function () {
                providerReady = true;
                resolve();
            };

            var script = document.createElement("script");
            script.src = config.scriptUrl + (config.scriptUrl.indexOf("?") >= 0 ? "&" : "?") + "onload=" + ONLOAD_CALLBACK;
            script.async = true;
            script.onerror = function () {
                if (providerLoaded === loading) {
                    providerLoaded = null;
                }
                reject(new Error("the provider's script could not be loaded"));
            };
            document.head.appendChild(script);
        });

        providerLoaded = loading;
        return loading;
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
        showChallenge(false);

        if (pending) {
            if (error) {
                pending.reject(error);
            } else {
                pending.resolve(token);
            }
        }
    }

    /**
     * The widget's container covers the page, but lets clicks through and shows nothing until the user has to solve a
     * challenge: the page's own feedback (spinners, disabled buttons) is held back until there is a token, so a
     * challenge out of view would look like a page that does not respond.
     */
    function createTurnstileContainer() {
        var container = document.createElement("div");
        container.className = "bot-protection-widget";
        var style = container.style;
        style.position = "fixed";
        style.top = "0";
        style.right = "0";
        style.bottom = "0";
        style.left = "0";
        style.zIndex = "2147483647";
        style.display = "flex";
        style.alignItems = "center";
        style.justifyContent = "center";
        style.pointerEvents = "none";
        document.body.appendChild(container);
        return container;
    }

    /**
     * While the challenge shows, the container is a modal dialog and has the focus, so that keyboard and screen-reader
     * users learn that something waits for them; the focus goes back when it hides.
     */
    function showChallenge(show) {
        var container = turnstileContainer;

        if (!container) {
            return;
        }

        var shown = container.getAttribute("role") === "dialog";
        container.style.pointerEvents = show ? "auto" : "none";
        container.style.background = show ? "rgba(0, 0, 0, 0.4)" : "";

        if (show && !shown) {
            focusBeforeChallenge = document.activeElement;
            container.setAttribute("role", "dialog");
            container.setAttribute("aria-modal", "true");
            container.tabIndex = -1;
            // the widget's iframe is named by the provider; the container is the fallback
            (container.querySelector("iframe") || container).focus();
        } else if (!show && shown) {
            container.removeAttribute("role");
            container.removeAttribute("aria-modal");
            container.removeAttribute("tabindex");
            var active = document.activeElement;
            if ((!active || active === document.body || container.contains(active)) && focusBeforeChallenge &&
                focusBeforeChallenge !== document.body && document.contains(focusBeforeChallenge)) {
                focusBeforeChallenge.focus();
            }
            focusBeforeChallenge = null;
        }
    }

    function turnstileToken(deadline) {
        return new Promise(function (resolve, reject) {
            var turnstile = window.turnstile;

            if (!turnstile) {
                reject(new Error("Turnstile is not available"));
                return;
            }

            pendingTurnstile = {resolve: resolve, reject: reject, deadline: deadline};

            if (turnstileWidgetId === null) {
                turnstileContainer = createTurnstileContainer();

                // invisible unless the provider decides the user must interact (managed mode)
                turnstileWidgetId = turnstile.render(turnstileContainer, {
                    sitekey: config.siteKey,
                    action: config.action,
                    execution: "execute",
                    appearance: "interaction-only",
                    // the widget is reset before each token, and a timed-out challenge fails the request
                    "refresh-expired": "never",
                    "refresh-timeout": "never",
                    callback: function (token) {
                        settleTurnstile(null, token);
                    },
                    "error-callback": function (code) {
                        settleTurnstile(new Error("Turnstile error " + code));
                        return true;
                    },
                    "timeout-callback": function () {
                        settleTurnstile(new Error("the Turnstile challenge was not solved in time"));
                    },
                    "unsupported-callback": function () {
                        settleTurnstile(new Error("Turnstile does not support this browser"));
                    },
                    "before-interactive-callback": function () {
                        if (pendingTurnstile) {
                            pendingTurnstile.deadline.extend(INTERACTIVE_TIMEOUT_MS);
                        }
                        showChallenge(true);
                    },
                    "after-interactive-callback": function () {
                        showChallenge(false);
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
            return withDeadline(function (deadline) {
                return loadProvider().then(function () {
                    if (deadline.expired) {
                        // the queue has moved on: this request must not take the widget from the next one
                        throw new Error("no token in time");
                    }
                    return config.provider === "turnstile" ? turnstileToken(deadline) : recaptchaToken();
                });
            });
        });

        tokenQueue = token.then(noop, noop);

        return token;
    }

    function noop() {
    }

    /**
     * Rejects when the token takes longer than TOKEN_TIMEOUT_MS (extended while the user solves a challenge), so that
     * a provider that never answers cannot hold up this request, nor every request queued after it.
     */
    function withDeadline(getTokenBefore) {
        return new Promise(function (resolve, reject) {
            var timer = null;
            var deadline = {
                expired: false,
                extend: function (ms) {
                    clearTimeout(timer);
                    timer = setTimeout(expire, ms);
                }
            };

            function expire() {
                deadline.expired = true;
                if (!providerReady) {
                    // try loading it again next time
                    providerLoaded = null;
                }
                // also releases the widget for the next token
                settleTurnstile(new Error("no answer from the provider in time"));
                reject(new Error("no token in time"));
            }

            deadline.extend(TOKEN_TIMEOUT_MS);

            getTokenBefore(deadline).then(function (token) {
                clearTimeout(timer);
                resolve(token);
            }, function (error) {
                clearTimeout(timer);
                reject(error);
            });
        });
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
        return Date.now() >= tokenOptionalUntil && isCheckedRequest(method, target);
    }

    /**
     * Whether the server checks the request: it is not a GET, HEAD or OPTIONS, and goes to one of the authenticator's
     * endpoints.
     */
    function isCheckedRequest(method, target) {
        if (UNCHECKED_METHODS.indexOf(String(method || "GET").toUpperCase()) >= 0) {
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

        var pathname = normalizePath(url.pathname);

        return protectedPaths.some(function (path) {
            return pathname === path || pathname.indexOf(path + "/") === 0;
        });
    }

    /**
     * Moves the window by what the server said in a response; nothing when it said nothing.
     */
    function noteWindow(value) {
        if (value === null || value === undefined || value === "") {
            return;
        }

        var seconds = Number(value);

        if (isFinite(seconds) && seconds >= 0) {
            tokenOptionalUntil = Date.now() + seconds * 1000;
        }
    }

    /**
     * Reads the window from the response headers as soon as they arrive, before the page's own handlers see the
     * response and maybe send the next request.
     */
    function watchWindow(xhr) {
        var seen = false;

        function onChange() {
            if (!seen && xhr.readyState >= 2) {
                seen = true;
                xhr.removeEventListener("readystatechange", onChange);
                noteWindow(xhr.getResponseHeader(WINDOW_HEADER));
            }
        }

        xhr.addEventListener("readystatechange", onChange);
    }

    function watchResponse(response) {
        return response.then(function (result) {
            if (result && result.headers) {
                noteWindow(result.headers.get(WINDOW_HEADER));
            }
            return result;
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
                // no requestSubmit (Safari before 16): fire the submit event, so that the page's own handlers run
                // (fragments/otp-input.vm fills in a field in one), then submit unless one of them cancels it
                if (submitter && submitter.name) {
                    var submitterField = document.createElement("input");
                    submitterField.type = "hidden";
                    submitterField.name = submitter.name;
                    submitterField.value = submitter.value;
                    form.appendChild(submitterField);
                }
                var submitEvent = new Event("submit", {bubbles: true, cancelable: true});
                var proceed;
                form.__botProtectionPassThrough = true;
                form.__botProtectionHasToken = true;
                try {
                    proceed = form.dispatchEvent(submitEvent);
                } finally {
                    form.__botProtectionPassThrough = false;
                    form.__botProtectionHasToken = false;
                }
                if (proceed) {
                    nativeSubmit.call(form);
                }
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
                // an explicit undefined (or any other falsy value) makes the request synchronous
                async: arguments.length < 3 || !!async
            };
            return nativeOpen.apply(this, arguments);
        };

        XMLHttpRequest.prototype.send = function () {
            var xhr = this;
            var args = arguments;
            var request = xhr.__botProtectionRequest;

            if (!request || !isCheckedRequest(request.method, request.url)) {
                return nativeSend.apply(xhr, args);
            }

            watchWindow(xhr);

            if (!request.async || !requestNeedsToken(request.method, request.url)) {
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

            if (!isCheckedRequest(method, url)) {
                return nativeFetch.apply(self, arguments);
            }

            if (!requestNeedsToken(method, url)) {
                return watchResponse(nativeFetch.apply(self, arguments));
            }

            return getTokenOrEmpty().then(function (token) {
                if (!token) {
                    return watchResponse(nativeFetch.call(self, input, init));
                }

                var headers = new Headers((init && init.headers) || (isRequest ? input.headers : undefined));
                headers.set(config.tokenHeader, token);

                return watchResponse(nativeFetch.call(self, input, Object.assign({}, init, {headers: headers})));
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
