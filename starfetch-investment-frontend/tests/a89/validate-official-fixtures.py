"""Validate supplied synthetic payloads against their declared A8/A9 component schemas.
Requires test-only Python jsonschema; no fixture is imported by production code.
"""
import json
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker
base=Path('tests/a89/contract-080')
spec=json.loads((base/'ADMIN_A8_A9_OPENAPI.json').read_text())
fixtures=json.loads((base/'ADMIN_A8_A9_FIXTURES.json').read_text())['fixtures']
assert spec['info']['version']=='0.8.0-a8a9' and len(fixtures)==24
for name,item in fixtures.items():
    schema={'$schema':'https://json-schema.org/draft/2020-12/schema','components':spec['components'],'$ref':'#/components/schemas/'+item['schema']}
    errors=list(Draft202012Validator(schema,format_checker=FormatChecker()).iter_errors(item['value']))
    assert not errors, f'{name}: {errors[0].message}'
    print(f'PASS {name} ({item["schema"]})')
print('PASS 24/24 official payload schemas; not operation, gateway, or backend replay')
