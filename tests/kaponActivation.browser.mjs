import assert from "node:assert/strict";
import { createServer } from "vite";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(process.env.KAPON_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.KAPON_PLAYWRIGHT_MODULE).href : "playwright");
const productionCss = readdirSync(new URL("../dist/assets/", import.meta.url)).find(name => /^index-.*\.css$/.test(name));
const cacheDir = mkdtempSync(join(tmpdir(), "capstone-kapon-activation-"));
const mocks = {
  "context/AppContext.jsx": `import {useEffect,useState} from 'react';
    import {subscribeKaponPromo,saveKaponPromo} from '/src/app/services/kaponPromo.js';
    export function useApp(){const [state,setState]=useState({kaponPromo:null,kaponPromoReady:false});
      useEffect(()=>subscribeKaponPromo(promo=>setState({kaponPromo:promo,kaponPromoReady:true}),error=>setState({kaponPromoReady:false,kaponPromoError:error.message})),[]);
      return {...state,kaponPromoAvailable:state.kaponPromo?.isActive===true,manageKaponPromo:async payload=>{
        const promo=await saveKaponPromo(payload);setState({kaponPromo:promo,kaponPromoReady:true});return promo;}};}`,
  "context/ToastContext.jsx": "export function useToast(){return {success(){},error(){}};}",
  "supabaseDatabase.js": "export const db={},isSupabaseConfigured=true;",
  "supabaseSession.js": `export const auth={currentUser:{id:new URLSearchParams(location.search).get('role')}};
    export async function getSupabaseAccessToken(){return 'test-'+auth.currentUser.id;}`,
  "database.js": `export const isPostgresEnabled=true;
    export const doc=(_db,collection,id)=>({collection,id});
    export function onSnapshot(){return ()=>{};}
    export async function getDoc(){const r=await fetch('/__promo-read');const record=await r.json();return {exists:()=>Boolean(record),data:()=>record};}
    export function runTransaction(){throw new Error('Generic writes must not be used');}`,
};
const server = await createServer({ configFile:false,cacheDir,logLevel:"silent",esbuild:{jsx:"automatic"},
  resolve:{dedupe:["react","react-dom"]},optimizeDeps:{include:["react","react-dom/client","react-dom","lucide-react","axios"]},
  define:{"import.meta.env.VITE_API_URL":JSON.stringify("/api")},server:{host:"127.0.0.1",port:0},
  plugins:[{name:"kapon-activation-fixture",enforce:"pre",
    resolveId(source){if(source==="/__entry.js")return "\0entry";
      const key=Object.keys(mocks).find(key=>source.endsWith('/'+key));if(key)return '\0mock:'+key;},
    load(id){if(id.startsWith('\0mock:'))return mocks[id.slice(6)];
      if(id==='\0entry')return `import React from 'react';import {createRoot} from 'react-dom/client';
        import {KaponPromoManager} from '/src/app/components/portal/KaponPromoManager.jsx';
        createRoot(document.getElementById('root')).render(React.createElement(KaponPromoManager));`;},
    configureServer(vite){vite.middlewares.use((req,res,next)=>{if(!req.url.startsWith('/__fixture'))return next();
      res.setHeader('Content-Type','text/html');res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/dist/assets/${productionCss}"></head><body><div id="root"></div><script type="module" src="/__entry.js"></script></body></html>`);});},
  }],
});
let browser;
try {
  await server.listen(); browser=await chromium.launch({headless:true,...(process.env.KAPON_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.KAPON_CHROMIUM_EXECUTABLE_PATH}:{})});
  const page=await browser.newPage();page.setDefaultTimeout(30000);
  const errors=[];page.on('pageerror',error=>errors.push(error.stack));
  let record=null; const writes=[];
  await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
  await page.route('**/api/auth/promotions/low-cost-kapon/clock',route=>route.fulfill({json:{serverNow:new Date().toISOString()}}));
  await page.route('**/__promo-read',route=>route.fulfill({json:record}));
  await page.route('**/api/auth/promotions/low-cost-kapon',route=>{
    const payload=route.request().postDataJSON();writes.push({payload,token:route.request().headers().authorization});
    record={...payload,isActive:payload.action!=='deactivate',revision:payload.expectedRevision+1};
    return route.fulfill({json:{promo:record}});
  });
  for(const role of ['admin','staff']){
    record=null;await page.goto(`${server.resolvedUrls.local[0]}__fixture?role=${role}`,{waitUntil:'domcontentloaded'});
    const activate=page.getByRole('button',{name:'Schedule Low-Cost Kapon',exact:true});
    await page.setViewportSize({width:role==='admin'?1280:390,height:role==='admin'?720:600});
    await activate.click();
    await page.waitForFunction(()=>document.querySelector('input[type="date"]')?.value);
    const geometry=await page.locator('dialog').evaluate(el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:innerWidth,height:innerHeight};});
    assert.ok(geometry.left>=0 && geometry.right<=geometry.width && geometry.top>=0 && geometry.bottom<=geometry.height);
    assert.equal(await page.locator('select').count(),0);
    const dates=await page.locator('input[type="date"]').evaluateAll(nodes=>nodes.map(n=>n.value));
    assert.ok(dates.every(Boolean));
    for (const name of [/Promotion Start:/,/Promotion End:/]) {
      await page.getByRole('button',{name}).click();
      const picker=page.getByRole('group',{name:name.source.replace(':','')+' time picker'});
      await picker.waitFor();
      const layout=await picker.evaluate(el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:innerWidth,height:innerHeight,insideDialog:el.closest('dialog')===document.querySelector('dialog')};});
      assert.ok(layout.insideDialog,'time choices must be rendered in the modal top layer');
      assert.ok(layout.left>=0 && layout.right<=layout.width && layout.top>=0 && layout.bottom<=layout.height);
      assert.equal(await picker.getByLabel('Hour').count(),1);
      assert.equal(await picker.getByLabel('Minute').count(),1);
      assert.equal(await picker.getByLabel('AM/PM').count(),1);
      await page.getByRole('button',{name:'Done'}).click();
    }
    await page.getByPlaceholder('https://forms.gle/...').fill('https://forms.gle/test123');
    await page.getByRole('button',{name:'Schedule Promotion',exact:true}).click();
    await page.getByRole('button',{name:'Edit Promo',exact:true}).waitFor();
    assert.equal(writes.length,role==='admin'?1:3);
    assert.equal(record.isActive,true);assert.equal(writes.at(-1).token,`Bearer test-${role}`);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.getByRole('button',{name:'Edit Promo',exact:true}).waitFor();
    await page.getByRole('button',{name:'Deactivate',exact:true}).click();
    await page.getByRole('button',{name:'Deactivate Promo',exact:true}).click();
    await activate.waitFor();assert.equal(record.isActive,false);
  }
  assert.equal(writes.length,4);assert.deepEqual(errors,[]);
  console.log('PASS: Admin/Staff promo controls load, activate, persist across reload, and deactivate while realtime never connects.');
} finally {
  await browser?.close();await server.close();rmSync(cacheDir,{recursive:true,force:true});
}
