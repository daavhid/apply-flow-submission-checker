import importlib.util,json,os,tempfile,unittest
from unittest.mock import patch
from pathlib import Path
spec=importlib.util.spec_from_file_location('deploy',Path(__file__).with_name('deploy.py'));deploy=importlib.util.module_from_spec(spec);spec.loader.exec_module(deploy)
class DeploymentTests(unittest.TestCase):
 def test_validated_sha_is_pinned_before_queueing(self):
  calls=[]
  def api(url,token=None,method='GET',data=None):
   calls.append((url,method,data));return {'deployments':[{'resource_uuid':'app','deployment_uuid':'deployment'}]}
  with patch.object(deploy,'request',side_effect=api),patch.object(deploy,'wait') as wait,patch.object(deploy,'health') as health:
   deploy.pin_and_deploy('https://coolify/api/v1','secret',{'uuid':'app','name':'Example','health':'https://example.test/health'},'a'*40)
  self.assertEqual(calls[0][1:],('PATCH',{'git_commit_sha':'a'*40,'is_auto_deploy_enabled':False}))
  self.assertEqual(calls[1][1],'POST');wait.assert_called_once_with('https://coolify/api/v1','secret','deployment','a'*40);health.assert_called_once()
 def test_wrong_deployed_revision_is_a_failure(self):
  with patch.object(deploy,'request',return_value={'status':'finished','commit':'b'*40}):
   with self.assertRaises(deploy.DeploymentError):deploy.wait('api','secret','run','a'*40)
 def test_failed_release_does_not_queue_another_release(self):
  with patch.object(deploy,'request',return_value={'status':'failed'}) as request:
   with self.assertRaises(deploy.DeploymentError):deploy.wait('api','secret','run','a'*40)
   self.assertEqual(request.call_count,1)
 def test_pull_requests_cannot_deploy(self):
  env={'GITHUB_SHA':'a'*40,'GITHUB_EVENT_NAME':'pull_request','GITHUB_REF':'refs/heads/main'}
  with patch.dict(os.environ,env,clear=True),patch('builtins.open',unittest.mock.mock_open(read_data=json.dumps({'branch':'main','applications':[]}))),patch.object(deploy,'request') as request:
   with self.assertRaises(deploy.DeploymentError):deploy.main()
   request.assert_not_called()
 def test_superseded_revision_does_not_deploy(self):
  env={'GITHUB_SHA':'a'*40,'GITHUB_EVENT_NAME':'push','GITHUB_REF':'refs/heads/main','GITHUB_REPOSITORY':'org/repo','GITHUB_TOKEN':'read-only'}
  with patch.dict(os.environ,env,clear=True),patch('builtins.open',unittest.mock.mock_open(read_data=json.dumps({'branch':'main','applications':[{'uuid':'app'}]}))),patch.object(deploy,'request',return_value={'object':{'sha':'b'*40}}) as request:
   deploy.main();self.assertEqual(request.call_count,1)
if __name__=='__main__':unittest.main()
