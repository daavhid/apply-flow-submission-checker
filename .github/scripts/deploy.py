#!/usr/bin/env python3
"""Deploy only the validated commit, then verify Coolify and public readiness."""
import base64
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

class DeploymentError(RuntimeError): pass

def request(url, token=None, method='GET', data=None):
    headers={'Accept':'application/json','User-Agent':'curl/8.5.0'}
    if token: headers['Authorization']='Bearer '+token
    if data is not None: headers['Content-Type']='application/json'
    req=urllib.request.Request(url,method=method,headers=headers,data=None if data is None else json.dumps(data).encode())
    try:
        with urllib.request.urlopen(req,timeout=45) as response:
            raw=response.read(2_000_000)
            if 'application/json' not in response.headers.get('Content-Type',''):
                raise DeploymentError('Expected JSON from deployment API')
            return json.loads(raw)
    except urllib.error.HTTPError as error:
        raise DeploymentError(f'Deployment API returned HTTP {error.code}') from None
    except (urllib.error.URLError,TimeoutError):
        raise DeploymentError('Deployment API connection failed') from None

def health(url, attempts=24, delay=5):
    for _ in range(attempts):
        try:
            req=urllib.request.Request(url,headers={'User-Agent':'curl/8.5.0','Cache-Control':'no-cache'})
            with urllib.request.urlopen(req,timeout=15) as result:
                if result.status==200:
                    if 'application/json' in result.headers.get('Content-Type',''):
                        body=json.loads(result.read(65536))
                        if body.get('status') in ['unavailable','error'] or body.get('ok') is False:
                            raise DeploymentError('Readiness rejected')
                    return
        except (urllib.error.URLError,TimeoutError,DeploymentError,ValueError): pass
        time.sleep(delay)
    raise DeploymentError('Public health check did not pass; inspect Coolify before retrying')

def wait(api, token, uuid, expected, timeout=2400):
    started=time.monotonic()
    while time.monotonic()-started<timeout:
        record=request(api+'/deployments/'+uuid,token)
        status=record.get('status')
        if status=='finished':
            if record.get('commit')!=expected:
                raise DeploymentError('Coolify deployed a different commit than the validated revision')
            return
        if status in ['failed','cancelled','canceled']:
            raise DeploymentError(f'Coolify deployment {uuid} {status}; existing healthy release is preserved')
        time.sleep(10)
    # Cancel only this workflow's deployment. Coolify protects a rollout already swapping containers.
    request(api+'/deployments/'+uuid+'/cancel',token,'POST',{})
    raise DeploymentError('Deployment timed out and cancellation was requested')

def pin_and_deploy(api, token, app, sha):
    uuid=app['uuid']
    request(api+'/applications/'+uuid,token,'PATCH',{'git_commit_sha':sha,'is_auto_deploy_enabled':False})
    result=request(api+'/deploy',token,'POST',{'uuid':uuid,'cancel_previous':'queued'})
    matches=[d for d in result.get('deployments',[]) if d.get('resource_uuid')==uuid and d.get('deployment_uuid')]
    if len(matches)!=1: raise DeploymentError('Coolify did not acknowledge exactly one deployment')
    deployment=matches[0]['deployment_uuid']
    print(f'Deploying {app["name"]}: {sha[:12]} ({deployment})',flush=True)
    wait(api,token,deployment,sha)
    health(app['health'])
    print(f'Healthy: {app["name"]}',flush=True)

def refresh_workers(api, token, workers, image):
    for worker in workers:
        current=request(api+'/services/'+worker['uuid'],token)
        compose=current.get('docker_compose_raw','')
        if not compose: raise DeploymentError('Worker service compose configuration is unavailable')
        updated,count=re.subn(r'(?m)^(\s*image:\s*)[^\n]+$',lambda m:m.group(1)+image,compose,count=1)
        if count!=1: raise DeploymentError('Worker image could not be updated safely')
        # Allow in-flight generation requests to finish on SIGTERM.
        if 'stop_grace_period:' not in updated:
            updated=re.sub(r'(?m)^(\s*)restart:[^\n]+$',lambda m:m.group(0)+'\n'+m.group(1)+'stop_grace_period: 600s',updated,count=1)
        request(api+'/services/'+worker['uuid'],token,'PATCH',{'docker_compose_raw':base64.b64encode(updated.encode()).decode()})
        request(api+'/services/'+worker['uuid']+'/start',token,'POST',{})
        print('Updated worker service: '+worker['name'],flush=True)

def main():
    with open('.github/deploy.json') as file: config=json.load(file)
    sha=os.environ.get('GITHUB_SHA','')
    if not re.fullmatch('[a-f0-9]{40}',sha): raise DeploymentError('A full validated commit SHA is required')
    if os.environ.get('GITHUB_EVENT_NAME') not in ['push','workflow_dispatch']:
        raise DeploymentError('Deployment is restricted to branch pushes and explicit workflow runs')
    if os.environ.get('GITHUB_REF')!='refs/heads/'+config['branch']:
        raise DeploymentError('Deployment is restricted to the production branch')
    repo=os.environ['GITHUB_REPOSITORY']
    latest=request('https://api.github.com/repos/'+repo+'/git/ref/heads/'+config['branch'],os.environ['GITHUB_TOKEN'])
    if latest['object']['sha']!=sha:
        print('Skipping superseded revision; a newer branch commit has its own pipeline.',flush=True);return
    api=os.environ.get('COOLIFY_URL','https://coolify.jhproit.com').rstrip('/')+'/api/v1'
    token=os.environ.get('COOLIFY_API_TOKEN','')
    if not token: raise DeploymentError('The repository deployment secret is missing')
    for app in config['applications']: pin_and_deploy(api,token,app,sha)
    if config.get('workers'):
        image=config['applications'][0]['uuid']+':'+sha
        refresh_workers(api,token,config['workers'],image)
    print('All production deployments passed.',flush=True)

if __name__=='__main__':
    try: main()
    except DeploymentError as error:
        print('Deployment failed: '+str(error),file=sys.stderr);sys.exit(1)
