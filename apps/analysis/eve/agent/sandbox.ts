import { defineSandbox } from 'eve/sandbox';
import { JustBashSandbox } from 'eve/sandbox/just-bash';

// eve requires a workspace provider even though model shell tools are disabled.
// A virtual workspace avoids requiring a Docker daemon inside the analysis service.
export const environment = JustBashSandbox.environment({ autoInstall: false });
export default defineSandbox(() => environment.open());
