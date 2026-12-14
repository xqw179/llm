// launchd cannot read Documents. Only this user's installed checkout opts in.
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const launcher = join(homedir(), '.local/bin/llm-local-gateway-start.sh');
if (process.cwd() === join(homedir(), 'Documents/WorkSpace/llm-local/ui') && existsSync(launcher)) {
  execFileSync(launcher, ['--stage'], { stdio: 'inherit' });
}
