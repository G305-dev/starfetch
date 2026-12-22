"""Validate all 33 official payloads against 0.8.1 component schemas only."""
import json
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker
base=Path('tests/a89/contract-081'); spec=json.loads((base/'ADMIN_A8_A9_OPENAPI.json').read_text()); fixtures=json.loads((base/'ADMIN_A8_A9_FIXTURES.json').read_text())['fixtures']
assert spec['info']['version']=='0.8.1-a8a9' and len(fixtures)==33
for name,item in fixtures.items():
 schema={'$schema':'https://json-schema.org/draft/2020-12/schema','components':spec['components'],'$ref':'#/components/schemas/'+item['schema']}
 errors=list(Draft202012Validator(schema,format_checker=FormatChecker()).iter_errors(item['value']))
 assert not errors, f'{name}: {errors[0].message}'
 print(f'PASS {name} ({item["schema"]})')
print('PASS 33/33 official 0.8.1 payload schemas; schema validation only.')
