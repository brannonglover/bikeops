// PostHog for the marketing site (bikeops.co). Included on every page.
// Sends to the "Bike Ops" PostHog project, the same one app.bikeops.co uses,
// so a visitor keeps one identity from first visit through sign-up.
(function () {
  var POSTHOG_PROJECT_KEY = "phc_sqJzR7LM6kWprJk6JUKLaSJ7kwcvsBsCVDKCpeRQ52sQ";
  var POSTHOG_API_HOST = "https://us.i.posthog.com";
  var POSTHOG_SITE = "bikeopsco";
  var POSTHOG_OPT_OUT_COOKIE = "bikeops_posthog_opt_out";
  var OPT_OUT_COOKIE_MAX_AGE = 60 * 60 * 24 * 365 * 2; // 2 years

  function getCookieDomain() {
    var host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") return "";
    var parts = host.split(".");
    return parts.length >= 2 ? "." + parts.slice(-2).join(".") : "." + host;
  }

  function setOptOutCookie(value) {
    var domain = getCookieDomain();
    var domainAttr = domain ? "; domain=" + domain : "";
    if (value) {
      document.cookie = POSTHOG_OPT_OUT_COOKIE + "=1; path=/; max-age=" + OPT_OUT_COOKIE_MAX_AGE + "; SameSite=Lax" + domainAttr;
    } else {
      document.cookie = POSTHOG_OPT_OUT_COOKIE + "=; path=/; max-age=0; SameSite=Lax" + domainAttr;
    }
  }

  function readOptOutCookie() {
    return document.cookie.split("; ").some(function (c) {
      return c === POSTHOG_OPT_OUT_COOKIE + "=1";
    });
  }

  function hasPostHogOptedOut() {
    var host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") return true;

    var optOut = new URLSearchParams(window.location.search).get("posthog_opt_out");
    try {
      if (optOut === "1" || optOut === "true") setOptOutCookie(true);
      else if (optOut === "0" || optOut === "false") setOptOutCookie(false);
      return readOptOutCookie();
    } catch (error) {
      return optOut === "1" || optOut === "true";
    }
  }

  if (!POSTHOG_PROJECT_KEY || hasPostHogOptedOut()) return;

  // prettier-ignore
  !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagPayload isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);

  // The 2026-01-30 defaults capture pageviews, page leaves (time on page and
  // scroll depth), autocapture clicks and web vitals, and keep the cookie on
  // .bikeops.co so app.bikeops.co continues the same visitor.
  window.posthog.init(POSTHOG_PROJECT_KEY, {
    api_host: POSTHOG_API_HOST,
    defaults: "2026-01-30",
  });
  window.posthog.register({ site: POSTHOG_SITE, section: sectionOf(window.location.pathname) });

  function sectionOf(path) {
    var first = (path || "/").split("/")[1] || "home";
    return first;
  }

  // Named events for the links that matter, so funnels don't depend on
  // autocapture selectors that change when the markup changes.
  document.addEventListener(
    "click",
    function (event) {
      var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
      if (!link) return;
      var href = link.getAttribute("href") || "";
      var cta = null;
      if (/app\.bikeops\.co\/signup/.test(href)) cta = "start_free";
      else if (/app\.bikeops\.co\/login/.test(href)) cta = "sign_in";
      else if (/^(mailto:|tel:)/.test(href)) cta = href.indexOf("mailto:") === 0 ? "email" : "phone";
      if (!cta) return;
      window.posthog.capture("cta_clicked", {
        cta: cta,
        cta_text: (link.textContent || "").trim().slice(0, 80),
        cta_location: link.closest("header") ? "header" : link.closest("footer") ? "footer" : "body",
        href: href,
      });
    },
    true
  );
})();
