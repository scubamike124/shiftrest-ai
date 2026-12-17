# Python port of the release candidate's GET-only @readonly Playwright checks
# (tests/e2e public/pricing, public/marketing, mobile/overflow, api site endpoints).
import asyncio, re, sys, json
from playwright.async_api import async_playwright, expect
BASE = sys.argv[1].rstrip("/")
expect.set_options(timeout=15_000)
MARKETING=[("/",r"AI companion that helps you sleep better"),("/features","."),("/science","."),("/contact","."),("/legal","Legal"),("/sleep","Build your soundscape")]
LEGAL="terms privacy cookies disclaimers subscription acceptable-use accessibility copyright electronic-consent license open-source regional security third-parties trademark".split()
PUBLIC_ROUTES="/ /features /science /pricing /paywall /auth /contact /sleep /reset-password /legal /legal/terms /legal/privacy /legal/cookies /legal/disclaimers /legal/subscription /legal/third-parties".split()
results=[]
def collect(page):
    errs=[]
    page.on("pageerror", lambda e: errs.append("pageerror: "+str(e)[:160]))
    def c(m):
        if m.type!="error": return
        t=m.text
        if re.search(r"Failed to load resource|favicon|ERR_INTERNET_DISCONNECTED|net::ERR_",t): return
        errs.append("console: "+t[:160])
    page.on("console", c); return errs
async def text(page,path):
    await page.goto(BASE+path); await expect(page.locator("h1").first).to_be_visible()
    return re.sub(r"\s+"," ",await page.locator("body").inner_text())
async def run(proj, ctx, name, fn):
    page=await ctx.new_page()
    try:
        r=await fn(page); results.append((proj,name,"SKIP" if r=="skip" else "PASS",""))
    except Exception as e:
        results.append((proj,name,"FAIL",re.sub(r"\s+"," ",str(e))[:230]))
    await page.close()
async def suite(browser, proj, opts, mobile):
    ctx=await browser.new_context(**opts)
    req=ctx.request
    for path in ["/pricing","/paywall"]:
        async def t(page,path=path):
            tx=await text(page,path)
            assert not re.search(r"lifetime (access|membership|plan|deal)",tx,re.I),"lifetime wording"
            assert not re.search(r"\$99\b",tx),"$99 shown"
            await expect(page.get_by_role("button",name=re.compile("lifetime",re.I))).to_have_count(0)
            await expect(page.get_by_role("link",name=re.compile("lifetime",re.I))).to_have_count(0)
        await run(proj,ctx,f"pricing: {path}: no lifetime offer is sold",t)
    async def t(page):
        tx=await text(page,"/paywall?plan=lifetime"); assert not re.search(r"Choose Lifetime|Buy lifetime|\$99",tx,re.I),"lifetime checkout offered"
    await run(proj,ctx,"pricing: /paywall?plan=lifetime does not offer a lifetime checkout",t)
    async def t(page):
        tx=await text(page,"/pricing")
        if not re.search(r"\$\d+\.\d{2}",tx): return "skip"
        assert "$7.99" in tx and "$49.99" in tx and re.search(r"14[- ]day",tx,re.I),"prices/trial missing"
        assert not re.search(r"\$99(\.00)?\b",tx),"$99 shown"
        for p in set(re.findall(r"\$\d+\.\d{2}",tx)): assert p in ["$7.99","$49.99","$0.00"],"unexpected price "+p
    await run(proj,ctx,"pricing: prices Monthly $7.99, Annual $49.99, 14-day free trial",t)
    async def t(page):
        tx=await text(page,"/legal/subscription"); assert re.search("subscription",tx,re.I)
        assert not re.search(r"(buy|purchase|get) (a )?lifetime",tx,re.I),"lifetime purchase terms"
    await run(proj,ctx,"pricing: subscription terms match the offer",t)
    for path,h1 in MARKETING:
        async def t(page,path=path,h1=h1):
            errs=collect(page); res=await page.goto(BASE+path); assert res.status<400,f"status {res.status}"
            await expect(page.locator("h1").first).to_be_visible()
            await expect(page.locator("h1").first).to_have_text(re.compile(h1,re.I))
            await expect(page.get_by_text(re.compile("Something went wrong",re.I))).to_have_count(0)
            assert errs==[],f"console errors {errs}"
        await run(proj,ctx,f"marketing: {path} renders without errors",t)
    for path,date in [("/legal","June 27, 2026"),("/legal/terms","June 27, 2026"),("/legal/privacy","November 15, 2026")]:
        async def t(page,path=path,date=date):
            errs=collect(page); r=await req.get(BASE+path); assert r.status==200; assert date in await r.text(),f"server HTML lacks {date}"
            await page.goto(BASE+path); await expect(page.locator("h1").first).to_be_visible()
            await expect(page.locator("body")).to_contain_text(f"Effective {date}." if path=="/legal" else f"Effective: {date}")
            await page.evaluate("() => { window.legalHydrationProbe = true }")
            nxt="terms" if path=="/legal/privacy" else "privacy"
            await page.get_by_role("link",name="Terms of Service" if nxt=="terms" else "Privacy Policy",exact=True).last.click()
            await expect(page).to_have_url(re.compile(f"/legal/{nxt}$"))
            assert await page.evaluate("() => window.legalHydrationProbe")==True,"full reload instead of client navigation"
            assert errs==[],f"hydration errors {errs}"
        await run(proj,ctx,f"marketing: {path}: policy date matches SSR after hydration",t)
    async def t(page):
        await page.goto(BASE+"/"); await expect(page).to_have_title(re.compile("RestPilot"))
        g=page.get_by_role("link",name=re.compile("Get started",re.I)).first
        await expect(g).to_be_visible(); await expect(g).to_have_attribute("href",re.compile("/auth"))
        await expect(page.get_by_role("link",name=re.compile("Sign in",re.I)).first).to_have_attribute("href",re.compile("/auth"))
        await expect(page.get_by_role("link",name=re.compile("app preview",re.I)).first).to_have_attribute("href",re.compile(r"/(pricing|paywall|auth)"),timeout=5000)
    await run(proj,ctx,"marketing: home: primary calls to action lead to sign-up and the app preview",t)
    async def t(page):
        await page.goto(BASE+"/")
        for n in ["Terms of Service","Privacy Policy","Cookie Policy"]: await expect(page.get_by_role("link",name=re.compile(n,re.I)).first).to_be_visible()
    await run(proj,ctx,"marketing: footer links to every policy the sign-up form references",t)
    for slug in LEGAL:
        async def t(page,slug=slug):
            res=await page.goto(BASE+f"/legal/{slug}"); assert res.status<400,f"status {res.status}"
            await expect(page.locator("h1").first).to_be_visible()
            await expect(page.locator("main, article, body").first).to_contain_text(re.compile("RestPilot",re.I))
        await run(proj,ctx,f"marketing: legal/{slug} is published",t)
    async def t(page):
        await page.goto(BASE+"/privacy"); await expect(page).to_have_url(re.compile("/legal/privacy"))
        await page.goto(BASE+"/terms"); await expect(page).to_have_url(re.compile("/legal/terms"))
    await run(proj,ctx,"marketing: /privacy and /terms redirect to the legal pages",t)
    async def t(page):
        res=await page.goto(BASE+"/this-page-does-not-exist-qa"); assert res.status in (200,404)
        await expect(page.get_by_text(re.compile(r"not found|404|doesn.t exist|can.t find",re.I)).first).to_be_visible()
    await run(proj,ctx,"marketing: unknown routes show a not-found page, not a crash",t)
    async def t(page):
        h=await req.get(BASE+"/"); assert h.status==200; csp=h.headers.get("content-security-policy","")
        assert "default-src 'self'" in csp,"CSP header missing default-src 'self'"; assert "frame-ancestors" in csp
        m=await req.get(BASE+"/manifest.webmanifest"); assert m.status==200,f"manifest {m.status}"; assert "RestPilot" in (await m.json())["name"]
        sw=await req.get(BASE+"/sw.js"); assert sw.status==200,f"sw.js {sw.status}"; assert "__WB_MANIFEST" not in await sw.text()
        assert (await req.get(BASE+"/api/public/health")).status==200
    await run(proj,ctx,"platform: security headers, manifest and service worker are served",t)
    async def t(page):
        r=await req.get(BASE+"/robots.txt"); assert r.status==200; assert re.search(r"Sitemap:\s*https://restpilotai\.com/",await r.text()),"robots sitemap host"
        s=await req.get(BASE+"/sitemap.xml"); assert s.status==200 and "<urlset" in await s.text()
    await run(proj,ctx,"platform: robots.txt and sitemap point at the owned domain",t)
    async def t(page):
        x=await (await req.get(BASE+"/sitemap.xml")).text(); assert "<urlset" in x
        for p in ["/dashboard","/profile","/memory","/lab"]: assert f"restpilotai.com{p}<" not in x
    await run(proj,ctx,"site endpoints: sitemap lists public pages only",t)
    if mobile:
        for path in PUBLIC_ROUTES:
            async def t(page,path=path):
                await page.goto(BASE+path); await expect(page.locator("h1").first).to_be_visible()
                o=await page.evaluate("() => { const d=document.documentElement; return [d.scrollWidth, d.clientWidth] }")
                assert o[0] <= o[1]+1, f"horizontal overflow {o}"
            await run(proj,ctx,f"mobile: no horizontal overflow: {path}",t)
        async def t(page):
            await page.goto(BASE+"/"); c=await page.locator('meta[name="viewport"]').get_attribute("content")
            assert "width=device-width" in c and not re.search(r"user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?\b",c),c
        await run(proj,ctx,"mobile: viewport meta does not block zoom",t)
    await ctx.close()
async def main():
    async with async_playwright() as pw:
        b=await pw.chromium.launch(headless=True)
        await suite(b,"desktop",dict(viewport={"width":1280,"height":720}),False)
        await suite(b,"iphone-se",dict(**pw.devices["iPhone SE (3rd gen)"]) | {} ,True)
        await b.close()
    f=[r for r in results if r[2]=="FAIL"]
    print(f"{BASE}: {len(results)} tests, {sum(r[2]=='PASS' for r in results)} passed, {len(f)} failed, {sum(r[2]=='SKIP' for r in results)} skipped")
    for r in f: print("FAIL",r[0],"|",r[1],"|",r[3])
asyncio.run(main())
