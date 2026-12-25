// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { rewriteCss } from '../../src/rewriter/css-rewriter.js'
import { rewriteHtml } from '../../src/rewriter/html-rewriter.js'
import { unminifyJs } from '../../src/rewriter/unminify.js'
import { RewriteService } from '../../src/rewriter/rewrite-service.js'
import { rewriteJsDetailed } from '../../src/rewriter/js-rewriter.js'
import { isCruftInline, isCruftMarkup, isCruftUrl, relaxWallFlags } from '../../src/rewriter/ux.js'

const URL_ = 'https://social.example/dir/page'
const at = (path: string): string => new URL(path, URL_).href
const withoutCore = (html: string): string => html.replace(/<style data-cb-core>[\s\S]*?<\/style>/, '')
const render = (html: string): string => withoutCore(rewriteHtml(html, URL_).html)

test('what has to be there first is listed; addresses become absolute', () => {
  const { html, needs } = rewriteHtml(`<script src=/a.js integrity=x></script><script type=module src=m.js></script><link rel=stylesheet href=/s.css><script src=/a.js></script><img src=/i.png data-src="/no"><a href="x?a=1&amp;b=2">x</a>`, URL_)
  assert.deepEqual(needs, [{ url: at('/a.js'), kind: 'script' }, { url: at('m.js'), kind: 'module' }, { url: at('/s.css'), kind: 'style' }])
  assert.ok(html.includes(`<script src="cbres:0:" data-cb-url="${at('/a.js')}">`), html)
  assert.ok(html.includes(`<img src="${at('/i.png')}" data-src="/no">`), html)
  assert.ok(html.includes(`href="${at('x')}?a=1&amp;b=2"`), html)
})

test('policies, hints and automatic loads leave the markup', () => {
  const out = render(`<meta http-equiv=Content-Security-Policy content="default-src 'self'"><link rel=preload href=/p.js><link rel=icon href=/f.ico><meta http-equiv=refresh content="5; url=/n"><iframe src="/f" srcdoc="&lt;b&gt;"></iframe>`)
  assert.equal(out, `<meta data-cb-refresh="refresh" content="5; url=/n"><iframe data-cb-src="${at('/f')}" data-cb-srcdoc="&lt;b&gt;"></iframe>`)
})

test('javascript: addresses and handlers are rewritten, plain text is not', () => {
  const out = render(`<a href="javascript:void(location.href='/x%20y')">j</a><button onclick="location.href = &quot;/h&quot;">h</button><button onclick="eval('x')">e</button>`)
  assert.ok(out.includes('javascript:void(__cb_loc.href='), out)
  assert.ok(out.includes('onclick="__cb_loc.href = &quot;/h&quot;"'), out)
  assert.ok(out.includes('onclick="eval(__cb_rw(\'x\'))"'), out)
  const inert = `<!-- <img src="/c"> <script>location</script> --><title><a href="/t"></title><textarea><img src="/ta"></textarea><script type="application/json">{"u":"<a href='/j'>"}</script>`
  assert.equal(render(inert), inert)
})

test('base, inline modules and import maps', () => {
  const { baseUrl, imports, importMap } = rewriteHtml(`<base href="https://cdn.example/assets/"><script type=importmap>{"imports":{"lib":"./lib.js"}}</script><script type=module>import 'lib'; import './x.js'</script>`, URL_)
  assert.equal(baseUrl, 'https://cdn.example/assets/')
  assert.deepEqual(imports, ['lib', 'https://cdn.example/assets/x.js'])
  assert.deepEqual(importMap, { lib: 'https://cdn.example/assets/lib.js' })
})

test('classic scripts rewrite later imports without sending those modules yet', () => {
  const { html, imports } = rewriteHtml(`<script>import('./lazy.js')</script>`, URL_)
  assert.deepEqual(imports, [])
  assert.ok(html.includes('__cb_import'), html)
})

test('CSS: comments, strings, @import, image-set() and escaping', () => {
  const baseUrl = 'https://social.example/styles/main.css'
  const inert = `/* url(/c.png) @import "/c.css"; */ a::after { content: "url(/s.png)" } .x { b: burl(/n) }`
  assert.equal(rewriteCss(inert, { baseUrl }), ` a::after { content: "url(/s.png)" } .x { b: burl(/n) }`)
  const out = rewriteCss(`@import url(a.css) screen; @IMPORT 'b.css'; .y { background: image-set("c.png" 1x, url(d.png) type("image/png")) }`, { baseUrl })
  for (const part of ['@import url("https://social.example/styles/a.css") screen', '@IMPORT url("https://social.example/styles/b.css")', 'image-set("https://social.example/styles/c.png" 1x, url("https://social.example/styles/d.png")']) assert.ok(out.includes(part), out)
})

test('tracking, ads and nomodule bundles leave the shared page; app scripts stay', () => {
  const { html, needs } = rewriteHtml(`
    <script src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
    <script nomodule src="/polyfills.js"></script>
    <script src="/analytics.js"></script>
    <script src="/app.js"></script>
    <script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('config','G-1');</script>
    <script>document.getElementById('go').onclick=()=>{}</script>
    <iframe src="https://www.googletagmanager.com/ns.html?id=GTM-1"></iframe>
    <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-1"></iframe></noscript>
    <iframe src="https://www.youtube.com/embed/xyz"></iframe>
    <img src="https://www.facebook.com/tr?id=1" width="1" height="1">
    <img src="/pic.png">
    <a href="/x" ping="https://www.google-analytics.com/collect">x</a>
  `, URL_)
  assert.deepEqual(needs, [{ url: at('/app.js'), kind: 'script' }])
  assert.equal(html.includes('googletagmanager'), false, html)
  assert.equal(html.includes('ns.html'), false, html)
  assert.equal(html.includes('polyfills.js'), false, html)
  assert.equal(html.includes('analytics.js'), false, html)
  assert.equal(html.includes('gtag('), false, html)
  assert.equal(html.includes('facebook.com/tr'), false, html)
  assert.equal(html.includes('ping='), false, html)
  assert.ok(html.includes(`src="cbres:0:" data-cb-url="${at('/app.js')}"`), html)
  assert.ok(html.includes('document.getElementById'), html)
  assert.ok(html.includes('youtube.com/embed/xyz'), html)
  assert.ok(html.includes(`src="${at('/pic.png')}"`), html)
  assert.equal(isCruftUrl('https://www.google.com/recaptcha/api.js'), true)
  assert.equal(isCruftUrl('https://www.docker.com/app/plugins/gravityformsrecaptcha/js/frontend.min.js?ver=2.2.3'), true)
  assert.equal(isCruftUrl('https://js.stripe.com/v3/'), true)
  assert.equal(isCruftUrl('https://js.stripe.com/v3/', 'https://stripe.com/docs'), false)
  assert.equal(isCruftUrl('https://js.stripe.com/v3/', 'https://news.example/story'), true)
  assert.equal(isCruftUrl('https://accounts.google.com/gsi/client', 'https://accounts.google.com/signin'), false)
  assert.equal(isCruftUrl('https://accounts.google.com/gsi/client', 'https://news.example/story'), true)
  assert.equal(isCruftUrl('https://www.paypal.com/sdk/js?client-id=x', 'https://www.paypal.com/checkout'), false)
  assert.equal(isCruftInline('Stripe("pk_test")', 'https://stripe.com/docs'), false)
  assert.equal(isCruftInline('Stripe("pk_test")', 'https://news.example/story'), true)
  assert.equal(isCruftUrl('https://cdn.tinypass.com/api/tinypass.min.js'), true)
  assert.equal(isCruftInline('document.querySelector("button").onclick=()=>gtag("event","x")'), false)
  assert.equal(isCruftUrl('https://scripts.simpleanalyticscdn.com/latest.js'), true)
  assert.equal(isCruftInline('var s=document.createElement("script");s.src="https://scripts.simpleanalyticscdn.com/latest.js";document.body.appendChild(s)'), true)
  assert.equal(isCruftUrl('https://static.licdn.com/aero-v1/sc/h/app.js'), false)
  assert.equal(isCruftUrl('https://snap.licdn.com/li.lms-analytics/insight.min.js'), true)
  assert.equal(isCruftUrl('https://www.gov.uk/assets/frontend/load-analytics-d5c92d4c.js'), true)
  assert.equal(isCruftUrl('https://en.wikipedia.org/w/load.php?modules=ext.centralNotice.startUp|ext.centralNotice.geoIP'), true)
  assert.equal(isCruftUrl('https://en.wikipedia.org/w/load.php?modules=startup&only=scripts'), false)
  assert.equal(isCruftUrl('https://assets.adobedtm.com/launch.min.js'), true)
  assert.equal(isCruftUrl('https://www.mozilla.org/media/js/gtm-snippet.cc9550e6b401.js'), true)
  assert.equal(isCruftUrl('https://www.mozilla.org/media/js/sentry.d1770d77b071.js'), true)
  assert.equal(isCruftUrl('https://www.mozilla.org/media/js/data.e306104f1b3c.js'), true)
  assert.equal(isCruftUrl('https://www.mozilla.org/media/js/site.c6d6f1fa36a4.js'), false)
  assert.equal(isCruftUrl('https://www.apple.com/metrics/ac-analytics/2.31.0/scripts/auto-init.js'), true)
  assert.equal(isCruftUrl('https://www.apple.com/v/homepage/a/scripts/main.built.js'), false)
  assert.equal(isCruftUrl('https://www.aljazeera.com/thirdparty/ampli.v10.js'), true)
  assert.equal(isCruftUrl('https://atl-onetrust-wrapper.atlassian.com/assets/atl-onetrust-wrapper.min.js'), true)
  assert.equal(isCruftUrl('https://cmp.lemonde.fr/js/lemonde.min.js'), true)
  assert.equal(isCruftUrl('https://cdn.bullwhip.cloud/sonar/vox-verge.umd.js'), true)
  assert.equal(isCruftUrl('https://assets.zephr.com/zephr-browser/1.9.1/zephr-browser.umd.js'), true)
  assert.equal(isCruftUrl('https://gitlab.com/assets/webpack/sentry.9c4d93aa.chunk.js'), true)
  assert.equal(isCruftUrl('https://gitlab.com/assets/webpack/tracker.dae76f32.chunk.js'), true)
  assert.equal(isCruftUrl('https://gitlab.com/assets/webpack/main.e24e9e84.chunk.js'), false)
  assert.equal(isCruftUrl('https://github.githubassets.com/assets/high-contrast-cookie-9da5ef4cac650208.js'), false)
  assert.equal(isCruftUrl('https://d0a7e.airbnb.com/tags.js'), true)
  assert.equal(isCruftUrl('https://www.elmundo.es/apw.js?v=3'), true)
  assert.equal(isCruftUrl('https://e00-elmundo.uecdn.es/assets/consent/v1/ueconsent-7146ed64b08728df3179beee787f57b485dc2dd4.min.js'), true)
  assert.equal(isCruftUrl('https://cdn.cxense.com/ari-ci.js'), true)
  assert.equal(isCruftUrl('https://www.paypal.com/sdk/js?client-id=x'), true)
  assert.equal(isCruftUrl('https://challenges.cloudflare.com/turnstile/v0/api.js'), true)
  assert.equal(isCruftUrl('https://cdn.optimizely.com/js/123.js'), true)
  assert.equal(isCruftUrl('https://www.lemonde.fr/_fs-ch-1T1wmsGaOgGaSxcX/assets/init.js'), true)
  // A site that checks its visitors first is nothing but this until it has run.
  assert.equal(isCruftUrl('https://www.booking.com/__challenge_h78IRKX3kpQxScCExxShBNwRUlb/d8c14d4960ca/a18a4859af9c/challenge.js'), false)
  assert.equal(isCruftUrl('https://maps.googleapis.com/maps/api/js'), false)
  assert.equal(isCruftUrl('https://www.youtube.com/iframe_api'), false)
  assert.equal(isCruftUrl('https://sf16-website-login.neutral.tiktokcdn-eu.com/obj/tiktok/webapp/main/js/npm-dp-byted-tea-sdk-oversea.f4e273c4.js'), true)
  assert.equal(isCruftUrl('https://assets.twitch.tv/eppo/api/flag-config/v1/config?sdkName=js-sdk-client'), true)
  assert.equal(isCruftUrl('https://assets.twitch.tv/assets/flags-b2e89051bdd09747bf5c.js'), false)
  assert.equal(isCruftUrl('https://fscdn.eppo.cloud/api/flag-config/v1/config'), true)
  assert.equal(isCruftUrl('https://cdn.launchdarkly.com/sdk.js'), true)
  assert.equal(isCruftUrl('https://s.pinimg.com/webapp/GoogleOneTap-f1f9acf49986b4d1.mjs'), true)
  assert.equal(isCruftUrl('https://accounts.google.com/gsi/client'), true)
  assert.equal(isCruftUrl('https://news.google.com/swg/js/v1/swg.js'), true)
  assert.equal(isCruftUrl('https://shopify-assets.shopifycdn.com/shopifycloud/dux/dux-portal-8.9.0.min.js'), true)
  assert.equal(isCruftUrl('https://wac-web.prod-east.frontend.public.atl-paas.net/assets/chat-widget-omni-channel-ui.a845ceac.js'), true)
  assert.equal(isCruftUrl('https://www.spiegel.de/c3650cdf-216a-4ba2-80b0-9d6c540b105e58d2670b-ea0f-484e-b88c-0e2c1499ec9bd71e4b42-8570-44e3-89b6-845326fa43b6'), true)
  assert.equal(isCruftUrl('https://js.datadome.co/tags.js'), true)
  assert.equal(isCruftUrl('https://sdk.mrf.io/statics/marfeel-sdk.js?id=2247'), true)
  assert.equal(isCruftUrl('https://content.zeotap.com/sdk/idp.min.js'), true)
  assert.equal(isCruftUrl('https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js'), true)
  assert.equal(isCruftUrl('https://sf16-website-login.neutral.tiktokcdn-eu.com/obj/tiktok_web_login_static_eu/tiktok/webapp/main/react-compiler/webapp-desktop/static/js/secsdk_runtime_bundler_1104_ebc73ad6.js'), false)
  assert.equal(isCruftInline('function getSdkDidomi(){window.gdprAppliesGlobally=true} getSdkDidomi(); localStorage.getItem("geocached")'), true)
})

test('consent banners, ad slots, payments, captchas and paywalls leave the shared page; the article stays', () => {
  const rewritten = rewriteHtml(`
    <html><head><title>Story</title></head><body>
    <div id="global-cookie-message" class="govuk-cookie-banner"><p>Cookies on this site</p></div>
    <ghcc-consent id="ghcc">Manage cookies</ghcc-consent>
    <aside class="moz-consent-banner" id="moz-consent-banner">Help us improve</aside>
    <div data-component="ad-slot"><div id="dotcom-interstitial"></div></div>
    <div class="ad-slot-header__wrapper"><div class="ad-slot ad-slot">Advertisement</div></div>
    <ins class="adsbygoogle"></ins>
    <script type="text/plain" data-gdpr-purposes="ads" data-gdpr-src="https://www.googletagmanager.com/gtm.js?id=G-1"></script>
    <script type="text/plain" data-gdpr-purposes="mediaPlatforms" data-gdpr-src="/social.js"></script>
    <script src="https://js.stripe.com/v3/"></script>
    <script src="https://www.google.com/recaptcha/api.js"></script>
    <script src="https://cdn.optimizely.com/js/1.js"></script>
    <div class="g-recaptcha" data-sitekey="x"></div>
    <div class="StripeElement" id="card-element"></div>
    <article><h1>Core story</h1><p>The page itself.</p></article>
    <div id="paywall" class="tp-modal">Subscribe to keep reading</div>
    <div id="dux-privacy">Cookie choices</div>
    <div id="credential_picker_container">Sign in with Google</div>
    <script src="https://accounts.google.com/gsi/client"></script>
    <script src="https://assets.twitch.tv/eppo/api/flag-config/v1/config"></script>
    <script>function getSdkDidomi(){window.gdprAppliesGlobally=true} getSdkDidomi(); localStorage.getItem("geocached")</script>
    </body></html>
  `, URL_).html
  const html = withoutCore(rewritten)
  assert.equal(html.includes('Cookies on this site'), false, html)
  assert.equal(html.includes('ghcc-consent'), false, html)
  assert.equal(html.includes('Help us improve'), false, html)
  assert.equal(html.includes('ad-slot'), false, html)
  assert.equal(html.includes('adsbygoogle'), false, html)
  assert.equal(html.includes('data-gdpr-src="https://www.googletagmanager.com/gtm.js'), false, html)
  assert.ok(html.includes('/social.js'), html)
  assert.ok(html.includes('Core story'), html)
  assert.equal(html.includes('Subscribe to keep reading'), false, html)
  assert.equal(html.includes('js.stripe.com'), false, html)
  assert.equal(html.includes('recaptcha/api.js'), false, html)
  assert.equal(html.includes('optimizely.com'), false, html)
  assert.equal(html.includes('g-recaptcha'), false, html)
  assert.equal(html.includes('StripeElement'), false, html)
  assert.equal(html.includes('dux-privacy'), false, html)
  assert.equal(html.includes('credential_picker_container'), false, html)
  assert.equal(html.includes('accounts.google.com/gsi/client'), false, html)
  assert.equal(html.includes('flag-config'), false, html)
  assert.equal(html.includes('getSdkDidomi'), false, html)
  assert.ok(rewritten.includes('data-cb-core'), rewritten)
  assert.equal(isCruftMarkup('div', name => name === 'class' ? 'govuk-cookie-banner' : null), true)
  assert.equal(isCruftMarkup('article', () => null), false)
  assert.equal(isCruftMarkup('ytd-consent-bump-v2-lightbox', () => null), true)
  assert.equal(rewriteHtml('<body><h1>Lisbon</h1><ytd-consent-bump-v2-lightbox>Before you continue to YouTube</ytd-consent-bump-v2-lightbox></body>', URL_).html.includes('Before you continue to YouTube'), false)
})

test('first-party walls leave the reading page, and wall flags stay off', () => {
  const rewritten = rewriteHtml(`
    <html><head><title>Story</title>
    <script>window.env={"enablePaywall":true,"disablePaywall":false,"paywall_regional_flags":{"US":{"meterPaywallOff":false,"regwallOff":false}}}</script>
    </head><body>
    <article class="article user-account-reg-wall--activated" data-show-paywall="true" data-show-regwall="true"><h1>Core story</h1><p>The page itself.</p></article>
    <div class="regwall-gate">Create an account to keep reading</div>
    <div class="paywall-overlay">Subscribe to keep reading</div>
    <div data-area="paywall">Jetzt Artikel freischalten</div>
    </body></html>
  `, URL_).html
  const html = withoutCore(rewritten)
  assert.ok(html.includes('Core story'), html)
  assert.ok(html.includes('The page itself.'), html)
  assert.ok(html.includes('user-account-reg-wall--activated'), html)
  assert.equal(html.includes('regwall-gate'), false, html)
  assert.equal(html.includes('paywall-overlay'), false, html)
  assert.equal(html.includes('Jetzt Artikel freischalten'), false, html)
  assert.equal(html.includes('"enablePaywall":true'), false, html)
  assert.equal(html.includes('"disablePaywall":false'), false, html)
  assert.equal(html.includes('"meterPaywallOff":false'), false, html)
  assert.equal(html.includes('"regwallOff":false'), false, html)
  assert.ok(html.includes('"enablePaywall":false'), html)
  assert.ok(html.includes('"meterPaywallOff":true'), html)
  assert.ok(html.includes('data-show-paywall="false"'), html)
  assert.equal(relaxWallFlags('meterPaywallOff:!0,enablePaywall:!1'), 'meterPaywallOff:!0,enablePaywall:!1')
  assert.equal(rewriteJsDetailed('const flags={meterPaywallOff:false,enablePaywall:true}').code, 'const flags={meterPaywallOff:true,enablePaywall:false}')
  assert.equal(isCruftMarkup('div', name => name === 'class' ? 'regwall-gate' : null), true)
  assert.equal(isCruftMarkup('div', name => name === 'data-area' ? 'paywall' : null), true)
  assert.equal(isCruftMarkup('article', name => name === 'class' ? 'user-account-reg-wall--activated' : null), false)
})

test('scripts are rewritten off the main thread, however deeply nested', async t => {
  const service = new RewriteService()
  t.after(() => service.close())
  const [plain, deep, broken] = await Promise.all([
    service.rewrite('location.href', {}), service.rewrite(`if (a) {} ${'else if (a) {} '.repeat(20_000)} else location.reload()`, {}), service.rewrite('location (', {}),
  ])
  assert.equal(plain.code, '__cb_loc.href')
  assert.ok(deep.code.endsWith('else __cb_loc.reload()'))
  assert.deepEqual([broken.code, broken.parseFailed], ['location (', true])
})

test('readable mode pretty-prints a minified script before rewriting it', async t => {
  const service = new RewriteService(2, true)
  t.after(() => service.close())
  const { code } = await service.rewrite('var a=!0;location.href=a? "/x":"/y"', {})
  assert.match(code, /var a = true/)
  assert.match(code, /__cb_loc\.href/)
})

test('readable HTML rewrite pretty-prints inline scripts', () => {
  const { html } = rewriteHtml('<script>var a=!0;location.href</script>', URL_, { unminify: unminifyJs })
  assert.match(html, /var a = true/)
  assert.match(html, /__cb_loc\.href/)
  const fast = rewriteHtml('<script>var a=!0;location.href</script>', URL_).html
  assert.match(fast, /var a=!0/)
})

test('a settled page holds its scripts until they are hooked in', () => {
  const { html } = rewriteHtml('<script src="/a.js"></script><script type=module src="/m.js"></script><script>go()</script>', URL_, { holdScripts: true })
  assert.match(html, /type="application\/cb-script"[^>]*src="cbres:0:"|src="cbres:0:"[^>]*type="application\/cb-script"/)
  assert.match(html, /type="application\/cb-module"/)
  assert.match(html, /<script type="application\/cb-script">/)
  assert.equal(rewriteHtml('<script src="/a.js"></script>', URL_).html.includes('application/cb-script'), false)
})

test('markup written later keeps absolute script addresses', () => {
  const { html } = rewriteHtml('<script src="/p.js"><\/script><script>location.href</script>', URL_, { embed: false })
  assert.ok(html.includes(`src="${at('/p.js')}"`), html)
  assert.ok(html.includes('__cb_loc.href'), html)
  assert.equal(html.includes('cbres:'), false)
})
