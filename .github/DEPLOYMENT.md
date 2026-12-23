# Extension builds

Pushes to `main` trigger the private `applyflow-extension-packages` Coolify application. The Docker build runs the tests and creates both extension ZIPs. No public domain or host port is configured.

The running container holds the SQC bundle in `/artifacts/submission-checker-extension.zip` and the QA bundle in `/artifacts/applyflow-qa-extension.zip`. An operator with access to the Coolify host can retrieve the files with `docker cp`. To produce the same bundles locally, install the locked dependencies and run `npm run build:all`.
