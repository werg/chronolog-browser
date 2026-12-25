// SPDX-License-Identifier: MIT
// What a shared page needs for its own UX, and what is only weight: tracking, ads, session
// replay, old-browser bundles, consent banners, and the bootstraps that load them. Payments,
// captchas, paywalls, A/B tools, feature-flag fetches, login prompts and leftover access
// checks change the page per visitor or ask for a private step, so they leave the share.
// Maps, players and visible embeds stay.

const hostIs = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`)

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp',
  'com.br', 'net.br', 'org.br',
  'co.nz', 'co.in', 'com.sg', 'com.hk', 'com.mx', 'co.kr', 'com.tw',
])

function registrable(hostname: string): string {
  const h = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (!h || h === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return ''
  const parts = h.split('.').filter(Boolean)
  if (parts.length < 2) return ''
  const lastTwo = parts.slice(-2).join('.')
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join('.')
  return lastTwo
}

function sameSite(asset: URL, pageUrl?: string): boolean {
  if (!pageUrl) return false
  try {
    const page = new URL(pageUrl)
    const a = registrable(asset.hostname)
    const b = registrable(page.hostname)
    return Boolean(a && b && a === b)
  } catch {
    return false
  }
}

/** The site's own sign-in and subscription scripts stay when that site is the one being shared. */
const FIRST_PARTY_KEEP = /(?:^|\/)(?:gsi\/[^/]*|swg\/[^/]*|[^/]*GoogleOneTap[^/]*)(?:$|[/?#])/i

/** Boot-critical first-party SDKs the page needs even when the filename looks like flags or security. */
function bootCritical(url: URL): boolean {
  return /(?:^|\/)flags-[a-f0-9]+\.js$/i.test(url.pathname)
    || /secsdk_runtime_bundler/i.test(url.pathname)
    || /webmssdk/i.test(url.pathname)
}

/** First-party CDNs a payments site still needs when that site itself is shared. */
function siteCdn(asset: URL, pageUrl?: string): boolean {
  if (!pageUrl) return false
  try {
    const page = registrable(new URL(pageUrl).hostname)
    if (page === 'stripe.com' && hostIs(asset.hostname, 'stripe.network')) return true
    if (page === 'paypal.com' && hostIs(asset.hostname, 'paypalobjects.com')) return true
    return false
  } catch {
    return false
  }
}

/** Stripe and PayPal pages still need their own checkout bootstraps. */
function ownPayments(pageUrl?: string): boolean {
  if (!pageUrl) return false
  try {
    const page = registrable(new URL(pageUrl).hostname)
    return page === 'stripe.com' || page === 'paypal.com'
  } catch {
    return false
  }
}

/** Scripts a map, a player or a visible embed still needs. */
const KEEP_HOSTS = [
  'maps.googleapis.com', 'maps.google.com', 'maps.gstatic.com',
  'youtube.com', 'youtube-nocookie.com', 'ytimg.com', 'vimeo.com', 'vimeocdn.com',
  'platform.twitter.com', 'platform.x.com',
  // A site that checks its visitors first shows nothing at all until its own check has run.
  'awswaf.com',
]

/** Hosts that exist to measure, advertise, replay a session or run a chat or consent widget. */
const DROP_HOSTS = [
  'google-analytics.com', 'googletagmanager.com', 'googletagservices.com', 'googleadservices.com',
  'googlesyndication.com', 'doubleclick.net', 'analytics.google.com', 'adservice.google.com',
  'fundingchoicesmessages.google.com', 'imasdk.googleapis.com',
  'facebook.net',
  'hotjar.com', 'hotjar.io', 'fullstory.com', 'logrocket.com', 'logrocket.io', 'mouseflow.com',
  'crazyegg.com', 'luckyorange.com', 'smartlook.com', 'inspectlet.com', 'clarity.ms',
  'newrelic.com', 'nr-data.net', 'datadoghq.com', 'datadoghq.eu', 'browser-intake-datadoghq.com',
  'sentry.io', 'sentry-cdn.com', 'bugsnag.com', 'rollbar.com', 'raygun.io',
  'segment.com', 'segment.io', 'mixpanel.com', 'amplitude.com', 'heapanalytics.com', 'heap-api.com',
  'kissmetrics.com', 'chartbeat.com', 'chartbeat.net', 'parsely.com', 'parse.ly',
  'quantserve.com', 'quantcount.com', 'scorecardresearch.com', 'comscore.com', 'imrworldwide.com',
  'adsrvr.org', 'adnxs.com', 'amazon-adsystem.com', 'criteo.com', 'criteo.net',
  'taboola.com', 'outbrain.com', 'outbrainimg.com', 'pubmatic.com', 'rubiconproject.com',
  'openx.net', 'casalemedia.com', 'bidswitch.net', '3lift.com', 'sharethrough.com',
  'moatads.com', 'adsafeprotected.com', 'doubleverify.com', 'serving-sys.com',
  'cookielaw.org', 'cookiebot.com', 'onetrust.com', 'osano.com', 'trustarc.com',
  'didomi.io', 'privacy-center.org', 'usercentrics.eu', 'iubenda.com', 'cookieyes.com', 'termly.io',
  'sourcepoint.com', 'sp-prod.net', 'privacy-mgmt.com', 'consensu.org',
  'intercom.io', 'intercomcdn.com', 'zendesk.com', 'zdassets.com', 'drift.com', 'driftt.com',
  'crisp.chat', 'tawk.to', 'livechatinc.com', 'hs-scripts.com', 'hs-analytics.net', 'hs-banner.com',
  'hsadspixel.net', 'snap.licdn.com', 'ads.linkedin.com', 'ads-twitter.com', 'analytics.twitter.com',
  'tiktokw.us', 'sc-static.net',
  'cloudflareinsights.com', 'polyfill.io',
  'mc.yandex.ru', 'mc.yandex.com', 'an.yandex.ru',
  'bat.bing.com',
  'mxpnl.com',
  'simpleanalytics.com', 'simpleanalyticscdn.com',
  'plausible.io', 'umami.is', 'matomo.cloud', 'piwik.pro', 'usefathom.com',
  'collector.github.com', 'stats.wikimedia.org', 'intake-analytics.wikimedia.org', 'intake-logging.wikimedia.org',
  'narrative.io', 'bidr.io', 'agkn.com', 'exelator.com', 'bluekai.com', 'krxd.net',
  'demdex.net', 'omtrdc.net', '2o7.net', 'everesttech.net',
  'adform.net', 'adition.com', 'yieldlab.net', 'smartadserver.com',
  'teads.tv', 'spotxchange.com', 'spotx.tv',
  'adobedtm.com', 'tiqcdn.com', 'tealiumiq.com', 'ensighten.com',
  'onesignal.com', 'pushwoosh.com', 'airship.com', 'izooto.com',
  'klaviyo.com', 'privy.com', 'optinmonster.com', 'justuno.com',
  'addthis.com', 'sharethis.com', 'addtoany.com',
  'permutive.com', 'speedcurve.com', 'marfeel.com', 'pbstck.com', 'concert.io',
  'dap.digitalgov.gov',
  'lightning.cnn.com', 'agility.cnn.com',
  'atl-onetrust-wrapper.atlassian.com', 'cmp.lemonde.fr', 'bullwhip.cloud',
  'adtcdn.unidadeditorial.es', 'appsflyer.com', 'dynatrace.com', 'gtm.mozilla.org',
  'mparticle.com',
  'recaptcha.net', 'hcaptcha.com', 'challenges.cloudflare.com',
  'arkoselabs.com', 'funcaptcha.com', 'captcha-delivery.com', 'friendlycaptcha.com',
  'stripe.com', 'stripe.network', 'paypal.com', 'paypalobjects.com', 'braintreegateway.com',
  'adyen.com', 'checkout.com', 'klarna.com',
  'tinypass.com', 'piano.io', 'cxense.com', 'zephr.com', 'poool.fr', 'poool.tech', 'laterpay.net',
  'optimizely.com', 'optimizelyapis.com', 'vwo.com', 'visualwebsiteoptimizer.com',
  'abtasty.com', 'kameleoon.com', 'kameleoon.eu', 'dynamicyield.com', 'googleoptimize.com',
  'launchdarkly.com', 'launchdarkly.us', 'statsig.com', 'statsigapi.net', 'featuregates.org',
  'growthbook.io', 'split.io', 'flagsmith.com', 'eppo.cloud', 'configcat.com',
  'mrf.io', 'zeotap.com', 'datadome.co', 'appleid.cdn-apple.com',
]

/** First-party paths that are still only tracking, ads, consent or a tag container. */
const DROP_PATH = /(?:^|\/)(?:gtag\/js|gtm\.js|ga\.js|analytics\.js|fbevents\.js|hotjar-\d+\.js|clarity\.js|nr-spa-|newrelic|adsbygoogle|prebid(?:\.min)?\.js|gpt\.js|pubads_impl|admanager\.js|pagead\/|pixel\.js|cdn-cgi\/rum|polyfill(?:\.min)?\.js|load-analytics[^/]*|rum-loader[^/]*|rum-custom[^/]*|lux-measurer[^/]*|lux-reporter[^/]*|adfuel[^/]*|otsdkstub[^/]*|consent-banner[^/]*|cookie-banner[^/]*|cookiebanner[^/]*|gtm-snippet[^/]*|analytics\.client[^/]*|ac-analytics[^/]*|data-relay[^/]*|amplitude-libs[^/]*|ueconsent[^/]*|onetrust[^/]*|optanon[^/]*|TrackingService[^/]*|iqadcontroller[^/]*|jsll[^/]*|mparticle[^/]*|slardar[^/]*|chartbeatMab[^/]*|anltcs[^/]*|openx_async[^/]*|[^/]*tea-sdk[^/]*|sentry(?:[.-][^/]*)?|tracker(?:\.[^/]*)?|ampli(?:\.[^/]*)?|ads\.[^/]+\.js|[^/]*recaptcha[^/]*|[^/]*hcaptcha[^/]*|[^/]*turnstile[^/]*|challenge-platform|apw\.js|[^/]*tinypass[^/]*|[^/]*piano[^/]*|[^/]*optimizely[^/]*|[^/]*zephr[^/]*|[^/]*eppo[^/]*|[^/]*flag-config[^/]*|[^/]*launchdarkly[^/]*|[^/]*ldclient[^/]*|[^/]*statsig[^/]*|[^/]*growthbook[^/]*|[^/]*flagsmith[^/]*|[^/]*GoogleOneTap[^/]*|gsi\/[^/]*|swg\/[^/]*|[^/]*dux-portal[^/]*|[^/]*chat-widget[^/]*|[^/]*zeotap[^/]*|[^/]*marfeel[^/]*)(?:$|[/?#])/i

/** First-party paywall and fraud loaders that do not sit on a vendor host. A site's own check of its visitors stays: until it has run, that is the whole page. */
const DROP_ACCESS = /\/(?:cdn-cgi\/challenge|_fs-ch-[^/]+\/|c3650cdf-216a-4ba2-80b0-9d6c540b105e)/i

const DROP_DIR = /\/(?:metrics\/(?:ac-analytics|data-relay)|assets\/consent|cookies\/js|rcs_tracking-service|rcs_data-tracking|tiktok_privacy_protection_framework|tiktok-cookie-banner)\//i

const DROP_PIXEL = /(?:facebook\.com\/tr|google-analytics\.com\/(?:r\/)?collect|google-analytics\.com\/g\/collect|googletagmanager\.com\/(?:a|gtm)|doubleclick\.net\/|scorecardresearch\.com\/|quantserve\.com\/|bat\.bing\.com\/|px\.ads\.linkedin\.com\/|analytics\.tiktok\.com\/)/i

const INLINE_TRACKER = /(?:\bgtag\s*\(|\bGoogleAnalyticsObject\b|\b_gaq\b|\bga\s*\(\s*['"]create['"]|\bfbq\s*\(|\b_fbq\b|\bgoogletag\.(?:cmd|defineSlot|display|pubads)|\bgoogletag\s*=|\b_paq\b|\b__insp\b|\bhj\s*\(|static\.hotjar\.com|\bmixpanel\.(?:init|track)|\bamplitude\.(?:getInstance|init)|\banalytics\.load\s*\(|googletagmanager\.com\/gtm|google-analytics\.com\/analytics|cdn\.segment\.com|snap\.licdn\.com|connect\.facebook\.net|simpleanalyticscdn\.com|plausible\.io|umami\.is|window\.analytics\s*=\s*window\.analytics\s*\|\|)/

const INLINE_CONSENT = /(?:\bOneTrust\b|\bOptanon\b|otSDKStub|\bCookiebot\b|\bUserConsent\b|__tcfapi|__gpp\b|didomi|usercentrics|iubenda|cookieconsent)/i

const INLINE_SHARE = /(?:\bgrecaptcha\b|\bhcaptcha\b|\bturnstile\b|recaptcha\/api\.js|hcaptcha\.com|challenges\.cloudflare\.com|\bStripe\s*\(|js\.stripe\.com|paypal\.com\/sdk|\btinypass\b|\bpiano\.io\b|cdn\.cxense\.com|\bzephr\b|cdn\.optimizely\.com|visualwebsiteoptimizer\.com|\basync-hide\b)/i

/** App code that happens to mention a tracker still belongs on the page. */
const INLINE_APP = /\b(?:querySelector(?:All)?|getElementById|customElements|ReactDOM|webpackJsonp|__NEXT_DATA__|localStorage|sessionStorage)\b/

const URL_IN_CODE = /https?:\/\/[^"'\\\s)]+/gi

const CRUFT_MODULE = /^(?:ext\.centralNotice|ext\.wikimediaEvents|ext\.eventLogging)(?:\.|$)/i

const CRUFT_TAGS = new Set(['ghcc-consent', 'cookie-consent', 'cookie-consent-link', 'ytd-consent-bump-renderer', 'ytd-consent-bump-v2-lightbox', 'ytm-consent-bump-renderer'])

const CRUFT_ID = /^(?:onetrust-|CybotCookiebot|cookie-law-info|sp_message_container|qc-cmp2|truste-consent|consent_blackbar|didomi-|usercentrics-|iubenda-cs|osano-cm|ghcc$|global-cookie-message|moz-consent-banner|cookie-banner|cookieBanner|cc-banner|siteNotice$|div-gpt-ad|google_ads_|paywall$|paypal-button|dux-privacy|credential_picker_container)/i

const CRUFT_CLASS = /(?:^|\s)(?:onetrust[\w-]*|govuk-cookie-banner|gem-c-cookie-banner|moz-consent-banner|consent-banner|cookie-banner|cc-banner|cc-window|adsbygoogle|ad-slot[\w-]*|adslot[\w-]*|ds-ad-slot[\w-]*|dfp-slot|artdeco-global-alert--cookie_consent|tp-modal|tp-backdrop|g-recaptcha|grecaptcha-badge|h-captcha|cf-turnstile|StripeElement|paypal-buttons|paywall)(?:\s|$)/i

const WALL_TOKEN = /(?:paywall|regwall|reg-wall|meterwall|meter-wall|subwall|piano-?wall)/i
const CONTENT_ROOT = /^(?:html|body|article|main)$/i
const WALL_HOST = ':not(html):not(body):not(article):not(main):not([role="main"])'

/** Markup the shared page can hide even when a script puts it back. */
export const CRUFT_SELECTOR = [
  'ghcc-consent', 'cookie-consent', 'cookie-consent-link',
  '#ghcc', '#global-cookie-message', '#moz-consent-banner', '#siteNotice',
  '#onetrust-consent-sdk', '#onetrust-banner-sdk', '#onetrust-pc-sdk', '.onetrust-pc-dark-filter',
  '#CybotCookiebotDialog', '#CybotCookiebotDialogBodyUnderlay', '#cookie-law-info-bar', '#cookie-law-info-again',
  '[id^="sp_message_container"]', '#qc-cmp2-container', '.qc-cmp2-container',
  '#truste-consent-track', '#consent_blackbar', '#didomi-host', '#usercentrics-root', '#iubenda-cs-banner',
  '.osano-cm-window', '#osano-cm-dialog',
  '.govuk-cookie-banner', '.gem-c-cookie-banner', '.moz-consent-banner', '.consent-banner',
  '#cookie-banner', '.cookie-banner', '#cookieBanner', '.cc-banner', '#cc-banner', '.cc-window',
  '.artdeco-global-alert--cookie_consent',
  '[data-module="cookie-banner"]', '[data-testid="consent-banner"]', '[aria-label="Cookie Banner"]',
  '[data-component="ad-slot"]', '[data-testid="ad-unit"]', '[data-testid="dotcom-interstitial"]',
  '.adsbygoogle', 'ins.adsbygoogle', '[id^="div-gpt-ad"]', '[id^="google_ads_"]',
  '.ad-slot', '[class*="ad-slot"]', '[class*="AdSlot"]', '.ds-ad-slot', '.dfp-slot',
  '#paywall', '.paywall', '.tp-modal', '.tp-backdrop',
  `[class*="paywall" i]${WALL_HOST}`, `[id*="paywall" i]${WALL_HOST}`,
  `[class*="regwall" i]${WALL_HOST}`, `[class*="reg-wall" i]${WALL_HOST}`,
  `[class*="meterwall" i]${WALL_HOST}`, `[class*="meter-wall" i]${WALL_HOST}`,
  `[data-area="paywall"]${WALL_HOST}`, `[data-paywall]${WALL_HOST}`, `[data-regwall]${WALL_HOST}`,
  '.g-recaptcha', '.grecaptcha-badge', '.h-captcha', '.cf-turnstile',
  '.StripeElement', '.paypal-buttons', '[id^="paypal-button"]',
  '#dux-privacy', '#credential_picker_container',
  'ytd-consent-bump-renderer', 'ytd-consent-bump-v2-lightbox', 'ytm-consent-bump-renderer',
  'div[class^="ytd-consent"]',
].join(',')

export const CRUFT_CSS = `${CRUFT_SELECTOR}{display:none!important;visibility:hidden!important;pointer-events:none!important}.async-hide{opacity:1!important}`

/** Wall overlays the runtime hides and then unlocks, so the story underneath stays readable. */
export const WALL_SELECTOR = [
  '#paywall', '.paywall', '.tp-modal', '.tp-backdrop',
  `[class*="paywall" i]${WALL_HOST}`, `[id*="paywall" i]${WALL_HOST}`,
  `[class*="regwall" i]${WALL_HOST}`, `[class*="reg-wall" i]${WALL_HOST}`,
  `[class*="meterwall" i]${WALL_HOST}`, `[class*="meter-wall" i]${WALL_HOST}`,
  `[data-area="paywall"]${WALL_HOST}`, `[data-paywall]${WALL_HOST}`, `[data-regwall]${WALL_HOST}`,
].join(',')

function parsed(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

function kept(url: URL): boolean {
  if (KEEP_HOSTS.some(h => hostIs(url.hostname, h))) return true
  // A Facebook like or comment box is content; the pixel and the tracking SDK are not.
  if (hostIs(url.hostname, 'facebook.com') && /\/(?:plugins|dialog)\//i.test(url.pathname)) return true
  return false
}

function cruftModules(url: URL): boolean {
  if (!/(?:^|\/)load\.php$/i.test(url.pathname)) return false
  const modules = url.searchParams.get('modules')
  if (!modules) return false
  const list = modules.split(/[|,]/).map(part => part.trim()).filter(Boolean)
  return list.length > 0 && list.every(name => CRUFT_MODULE.test(name))
}

/** True when this address is a script, frame or pixel the shared UX does not need. */
export function isCruftUrl(raw: string, pageUrl?: string): boolean {
  const url = parsed(raw)
  if (!url || !/^https?:$/i.test(url.protocol)) return false
  if (kept(url) || bootCritical(url) || siteCdn(url, pageUrl)) return false
  const own = sameSite(url, pageUrl)
  if (!own && DROP_HOSTS.some(d => hostIs(url.hostname, d))) return true
  if (/^cmp\./i.test(url.hostname)) return true
  if (/(?:^|\.)cnn\.com$/i.test(url.hostname) && /zion/i.test(url.pathname + url.hostname)) return true
  if (hostIs(url.hostname, 'mozilla.org') && /\/media\/js\/(?:gtm-snippet|sentry|data)\./i.test(url.pathname)) return true
  if (hostIs(url.hostname, 'airbnb.com') && /\/tags\.js$/i.test(url.pathname)) return true
  if (cruftModules(url)) return true
  if (own && FIRST_PARTY_KEEP.test(url.pathname)) return false
  return DROP_ACCESS.test(url.pathname) || DROP_DIR.test(url.pathname) || DROP_PATH.test(url.pathname)
}

export function isCruftPixel(raw: string, pageUrl?: string): boolean {
  return isCruftUrl(raw, pageUrl) || DROP_PIXEL.test(raw)
}

function loadsOnlyCruft(code: string, pageUrl?: string): boolean {
  const urls = [...code.matchAll(URL_IN_CODE)].map(m => m[0].replace(/[.,;]+$/, ''))
  return urls.length > 0 && urls.every(url => isCruftUrl(url, pageUrl) || isCruftPixel(url, pageUrl))
}

export function isCruftInline(code: string, pageUrl?: string): boolean {
  const text = code.trim()
  if (!text) return false
  if (loadsOnlyCruft(text, pageUrl)) return true
  if (text.length > 3000) return false
  // A consent waiter can also touch storage; the share still does not need that bootstrap.
  if (/(?:getSdkDidomi|didomiOnReady|sdk\.privacy-center\.org)/i.test(text)) return true
  if (INLINE_APP.test(text)) return false
  return INLINE_TRACKER.test(text) || INLINE_CONSENT.test(text) || (!ownPayments(pageUrl) && INLINE_SHARE.test(text))
}

function wallMarkup(name: string, attr: (name: string) => string | null): boolean {
  const tag = name.toLowerCase()
  if (CONTENT_ROOT.test(tag) || (attr('role') ?? '') === 'main') return false
  if (WALL_TOKEN.test(attr('id') ?? '') || WALL_TOKEN.test(attr('class') ?? '')) return true
  if ((attr('data-area') ?? '') === 'paywall' || attr('data-paywall') !== null || attr('data-regwall') !== null) return true
  return WALL_TOKEN.test(attr('aria-label') ?? '')
}

/** True when this element is a consent banner, an ad slot, a payment, captcha or paywall overlay, or another overlay the page does not need. */
export function isCruftMarkup(name: string, attr: (name: string) => string | null): boolean {
  const tag = name.toLowerCase()
  if (CRUFT_TAGS.has(tag) || /^ytd-consent/i.test(tag) || /consent-bump/i.test(tag)) return true
  const id = attr('id') ?? ''
  if (id && CRUFT_ID.test(id)) return true
  const cls = attr('class') ?? ''
  if (cls && CRUFT_CLASS.test(cls)) return true
  if (tag === 'ins' && /\badsbygoogle\b/i.test(cls)) return true
  const module = attr('data-module') ?? ''
  if (/cookie-banner/i.test(module)) return true
  if ((attr('data-component') ?? '') === 'ad-slot') return true
  if ((attr('data-testid') ?? '') === 'ad-unit' || (attr('data-testid') ?? '') === 'consent-banner') return true
  if (/cookie banner/i.test(attr('aria-label') ?? '')) return true
  return wallMarkup(name, attr)
}

const WALL_OFF = /(["']?)([\w$]*(?:paywall|regwall|reg-wall|meterwall)Off)\1(\s*:\s*)(?:false|!1)\b/gi
const WALL_ON = /(["']?)(enable(?:Paywall|Regwall)|(?:paywall|regwall)Enabled)\1(\s*:\s*)(?:true|!0)\b/gi
const WALL_KEEP = /(["']?)(disable(?:Paywall|Regwall))\1(\s*:\s*)(?:false|!1)\b/gi
const WALL_SHOW = /\b(data-show-(?:paywall|regwall)\s*=\s*)(["']?)true\2/gi

/** First-party walls stay off so a shared copy can keep reading the page that is already there. */
export function relaxWallFlags(code: string): string {
  return code
    .replace(WALL_OFF, '$1$2$1$3true')
    .replace(WALL_ON, '$1$2$1$3false')
    .replace(WALL_KEEP, '$1$2$1$3true')
    .replace(WALL_SHOW, '$1$2false$2')
}
