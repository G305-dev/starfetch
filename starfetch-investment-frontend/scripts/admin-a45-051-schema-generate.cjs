// Build isolated 0.5.1 metadata from David's exact OpenAPI file; no runtime fixture imports.
const fs=require('node:fs');
const spec=JSON.parse(fs.readFileSync('tests/a45/contract-051/ADMIN_A4_A5_OPENAPI_0.5.1.json','utf8'));
if(spec.info?.version!=='0.5.1-a4a5')throw Error('Wrong contract');
const ref=r=>{if(!r?.$ref)return r;const prefix='#/components/responses/';if(!r.$ref.startsWith(prefix))throw Error('Unexpected response reference '+r.$ref);return spec.components.responses[r.$ref.slice(prefix.length)];};
const operations={};for(const [path,methods] of Object.entries(spec.paths))for(const [method,op] of Object.entries(methods)){if(!op.operationId)continue;const responses={};for(const [status,value] of Object.entries(op.responses||{})){const body=ref(value)?.content?.['application/json']?.schema;if(!body)throw Error('Missing response schema '+op.operationId+' '+status);responses[status]=body;}if(operations[op.operationId])throw Error('Duplicate operation');operations[op.operationId]={method:method.toUpperCase(),path,responses,request:op.requestBody?.content?.['application/json']?.schema??null};}
if(Object.keys(operations).length!==33)throw Error('Unexpected operation count');
// Strip documentation only; retain a schema property literally named description.
function clean(v,propertyMap=false){if(Array.isArray(v))return v.map(x=>clean(x));if(!v||typeof v!=="object")return v;const out={};for(const [k,x] of Object.entries(v)){if(!propertyMap&&k==="description")continue;out[k]=clean(x,!propertyMap&&k==="properties");}return out;}
fs.writeFileSync('lib/admin-api/a45-contract-051-schema.ts' ,'/** Generated from the supplied 0.5.1 OpenAPI; isolated metadata only. */\nexport const SCHEMAS_051 = '+JSON.stringify(clean(spec.components.schemas,true))+' as const;\nexport const OPERATIONS_051 = '+JSON.stringify(clean(operations,true))+' as const;\n');
console.log('Generated',Object.keys(spec.components.schemas).length,'schemas and',Object.keys(operations).length,'operations');
