// `fromIni({ profile })` ignores credentials in env vars, so `--profile` creds are also mounted as
// a credentials file under the same profile name.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { getEmbedConfig } from '../../local/embed-config.js';
import { displayUntrustedValue } from '../../utils/assembly-path.js';

/** Keep outside /var/task (code mount) and /root/ (user handler may mount or modify it). */
export function getContainerAwsCredentialsPath(): string {
  return `${getEmbedConfig().awsBindMountPath}/credentials`;
}

export interface ProfileCredentialsFile {
  hostPath: string;
  containerPath: string;
  profileName: string;
  dispose: () => Promise<void>;
}

export async function writeProfileCredentialsFile(
  profileName: string,
  creds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
): Promise<ProfileCredentialsFile> {
  if (profileName === '') {
    throw new Error('writeProfileCredentialsFile: profile name must not be empty.');
  }
  if (/[\r\n[\]]/.test(profileName)) {
    throw new Error(
      `writeProfileCredentialsFile: profile name ${displayUntrustedValue(profileName)} contains a forbidden character ` +
        `(any of CR, LF, '[', ']' would corrupt the INI file or the docker -e env var).`
    );
  }
  const dir = await mkdtemp(path.join(tmpdir(), `${getEmbedConfig().productName}-profile-creds-`));
  const hostPath = path.join(dir, 'credentials');
  const lines: string[] = [
    `[${profileName}]`,
    `aws_access_key_id = ${creds.accessKeyId}`,
    `aws_secret_access_key = ${creds.secretAccessKey}`,
  ];
  if (creds.sessionToken) {
    lines.push(`aws_session_token = ${creds.sessionToken}`);
  }
  // Some INI parsers, including older AWS SDKs, reject a file without a final newline.
  await writeFile(hostPath, lines.join('\n') + '\n', { mode: 0o600 });
  return {
    hostPath,
    containerPath: getContainerAwsCredentialsPath(),
    profileName,
    dispose: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** The `:ro` mount stops a compromised handler from tampering with the host-side credentials file. */
export function buildProfileCredentialsDockerArgs(
  file: ProfileCredentialsFile | undefined
): string[] {
  if (!file) return [];
  return [
    '-v',
    `${file.hostPath}:${file.containerPath}:ro`,
    '-e',
    `AWS_SHARED_CREDENTIALS_FILE=${file.containerPath}`,
    '-e',
    `AWS_PROFILE=${file.profileName}`,
  ];
}
