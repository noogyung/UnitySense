import {
  cmdExtractApi,
  cmdInstall,
  cmdTest,
  cmdTypecheck,
} from './commands/typecheckAndTest.mjs';
import {
  cmdBuildAll,
  cmdBuildAnalyzers,
  cmdBuildDaemon,
  cmdBuildExtension,
  cmdBuildLsp,
} from './commands/build.mjs';
import {
  cmdPackageVsix,
  cmdReleasePrepare,
  cmdVerifyReleaseTag,
} from './commands/packageAndRelease.mjs';
import { cmdVerifyInvariants } from './commands/invariants.mjs';

const [, , cmd, arg] = process.argv;
switch (cmd) {
  case 'install':
    cmdInstall();
    break;
  case 'extract:api':
    cmdExtractApi();
    break;
  case 'typecheck':
    cmdTypecheck();
    break;
  case 'test':
    cmdTest(arg);
    break;
  case 'build':
    cmdBuildAll();
    break;
  case 'build:analyzers':
    cmdBuildAnalyzers();
    break;
  case 'build:daemon':
    cmdBuildDaemon();
    break;
  case 'build:lsp':
    cmdBuildLsp();
    break;
  case 'build:extension':
    cmdBuildExtension();
    break;
  case 'package:vsix':
    cmdPackageVsix();
    break;
  case 'package:vsix:dev':
    cmdPackageVsix({ dev: true });
    break;
  case 'release:prepare':
    cmdReleasePrepare(arg);
    break;
  case 'verify:release-tag':
    cmdVerifyReleaseTag(arg);
    break;
  case 'verify:invariants':
    cmdVerifyInvariants();
    break;
  default:
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
}
