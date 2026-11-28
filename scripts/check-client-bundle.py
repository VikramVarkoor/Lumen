#!/usr/bin/env python3
"""Fails if anything secret is in the files the BROWSER downloads.

   usage: check-client-bundle.py <image | directory>
   An image name (anything with a colon or a slash) is unpacked with `docker create` + `docker cp` of /app/.next/static,
   which is exactly what the server hands to browsers. A directory is scanned as it is.

Looks for: secret-shaped strings (Groq, Google, Anthropic, OpenAI, AWS, GitHub keys, private keys), a Supabase JWT whose
role is service_role (the anon role is public by design and allowed), the VALUES of any secret setting present in the
environment (CI passes none; a local run with .env.local loaded does), the name of the admin-key setting, and source
maps (which would publish the original source).
"""
import base64, json, os, re, shutil, subprocess, sys, tempfile

SECRET_ENV = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'METRICS_TOKEN', 'ORIGIN_VERIFY_SECRET', 'REDIS_PASSWORD']
SHAPES = {
    'Groq key': re.compile(rb'gsk_[A-Za-z0-9]{20,}'),
    'Google API key': re.compile(rb'AIza[0-9A-Za-z_\-]{30,}'),
    'new-style Google key': re.compile(rb'\bAQ\.[A-Za-z0-9_\-]{30,}'),
    'Anthropic key': re.compile(rb'sk-ant-[A-Za-z0-9_\-]{20,}'),
    'OpenAI key': re.compile(rb'sk-(?:proj-)?[A-Za-z0-9_\-]{40,}'),
    'AWS access key id': re.compile(rb'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'),
    'private key block': re.compile(rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----'),
    'GitHub token': re.compile(rb'\bgh[pousr]_[A-Za-z0-9]{30,}\b'),
}
JWT = re.compile(rb'eyJ[A-Za-z0-9_\-]{8,}\.([A-Za-z0-9_\-]{8,})\.[A-Za-z0-9_\-]{8,}')


def jwt_role(payload: bytes):
    try:
        p = payload.decode() + '=' * (-len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(p)).get('role')
    except Exception:
        return None


def scan(root: str):
    findings, files, size, roles = [], 0, 0, {}
    values = [(n, os.environ[n].encode()) for n in SECRET_ENV if len(os.environ.get(n, '')) >= 8]
    for dirpath, _, names in os.walk(root):
        for name in names:
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            files += 1
            if name.endswith('.map'):
                findings.append(f'{rel}: a source map (it would publish the original source)')
            try:
                data = open(path, 'rb').read()
            except Exception:
                continue
            size += len(data)
            for label, rx in SHAPES.items():
                if rx.search(data):
                    findings.append(f'{rel}: looks like a {label}')
            for m in JWT.finditer(data):
                role = jwt_role(m.group(1))
                roles[role] = roles.get(role, 0) + 1
                if role == 'service_role':
                    findings.append(f'{rel}: a Supabase service_role key')
            for n, v in values:
                if v in data:
                    findings.append(f'{rel}: contains the value of {n}')
            if b'SUPABASE_SERVICE_ROLE_KEY' in data:
                findings.append(f'{rel}: mentions SUPABASE_SERVICE_ROLE_KEY (server-only setting)')
    return findings, files, size, roles


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    target = sys.argv[1]
    tmp = None
    if os.path.isdir(target):
        root = target
    else:
        tmp = tempfile.mkdtemp(prefix='lumen-bundle-')
        cid = subprocess.run(['docker', 'create', target], capture_output=True, text=True)
        if cid.returncode:
            sys.exit(f'could not create a container from {target}: {cid.stderr.strip()}')
        cid = cid.stdout.strip()
        try:
            cp = subprocess.run(['docker', 'cp', f'{cid}:/app/.next/static', tmp], capture_output=True, text=True)
            if cp.returncode:
                sys.exit(f'could not copy the browser files out of the image: {cp.stderr.strip()}')
        finally:
            subprocess.run(['docker', 'rm', '-f', cid], capture_output=True)
        root = tmp
    try:
        findings, files, size, roles = scan(root)
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    print(f'scanned {files} files, {size / 1024:.0f} KiB of browser code')
    print('Supabase JWTs found by role (anon is public by design): ' + (', '.join(f'{k}: {v}' for k, v in sorted(roles.items(), key=str)) or 'none'))
    if findings:
        print('FAILED:')
        for f in sorted(set(findings)):
            print('  ' + f)
        sys.exit(1)
    print('OK: no secret in the browser files')


if __name__ == '__main__':
    main()
