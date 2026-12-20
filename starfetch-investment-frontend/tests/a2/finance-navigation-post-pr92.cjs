'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),ts=require('typescript'),path=require('path'),Module=require('module');
const orig=Module._resolveFilename;Module._resolveFilename=function(n,...a){return orig.call(this,n.startsWith('@/')?path.resolve(n.slice(2)):n,...a)};
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,f);
const {visibleNav,ADMIN_NAV_ITEMS}=require('../../lib/admin/navigation.ts');
test('finance navigation requires the actual finance.read grant, independent of role',()=>{const has=p=>visibleNav(p).flatMap(x=>x.items).some(x=>x.href==='/admin/finance');assert.equal(ADMIN_NAV_ITEMS.filter(x=>x.href==='/admin/finance')[0].permission,'finance.read');assert.equal(has(['finance.read']),true);for(const p of [[],['finance.approve'],['SUPER_ADMIN'],['transactions.read']])assert.equal(has(p),false)});
