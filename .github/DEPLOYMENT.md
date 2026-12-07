Production delivery
===================
Pushes and pull requests run the same validation script at `.github/scripts/validate.sh`.
Production images must build successfully before the deployment job runs. Actions are
pinned to reviewed commit hashes. Dependencies install from lockfiles with lifecycle
scripts disabled. Pull requests cannot deploy and receive no production credentials.

The production branch is defined in `deploy.json`. Deployment checks that the tested
commit is still the branch head, pins that exact SHA in Coolify, waits for rollout
completion, verifies the deployed SHA, and checks public readiness. Raw push-triggered
Coolify auto-deploy must remain disabled so it cannot bypass these checks. Coolify
starts the new container and waits for health before removing the previous release.

The repository secret `COOLIFY_API_TOKEN` is limited to this repository's Coolify
resources. Runtime secrets remain encrypted in Coolify and are not passed to CI.
Use Actions → CI / CD → Run workflow to retry a production release. The previous
image is retained for rollback in Coolify. An older superseded commit is skipped.

Extension ZIP files, where applicable, are downloadable from the successful Actions
run. Cuewave additionally includes its extension ZIP in the gateway `/downloads/`.
