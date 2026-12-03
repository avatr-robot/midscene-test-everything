import { serveDevice } from '@midscene/connect/server';
import chalk, { chalkStderr } from 'chalk';
import { Command, InvalidArgumentError } from 'commander';

export function createConnectCommand(name: string, description: string) {
  return new Command(name)
    .description(description)
    .allowExcessArguments(false)
    .option('--host <host>', 'Listen address for the Connect API', '127.0.0.1')
    .option(
      '--port <port>',
      'Port for the Connect API',
      (value) => {
        const port = Number(value);
        if (!/^\d+$/.test(value) || port > 65535) {
          throw new InvalidArgumentError(
            'Expected an integer between 0 and 65535.',
          );
        }
        return port;
      },
      5820,
    )
    .option(
      '--token <token>',
      'Bearer token for the Connect API (generated on non-loopback hosts if omitted)',
      (value) => {
        const token = value.trim();
        if (!token) throw new InvalidArgumentError('Token must not be empty.');
        return token;
      },
    );
}

export function reportCliError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    message.replace(/`[^`\n]+`/g, (command) => chalkStderr.cyan(command)),
  );
  process.exitCode = 1;
}

/** Start a single-device Connect service in the foreground. */
export async function serveConnectCli(...args: Parameters<typeof serveDevice>) {
  const { url, token, close } = await serveDevice(...args);
  const stop = () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    void close().then(
      () => process.exit(process.exitCode ?? 0),
      (error) => {
        reportCliError(error);
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const docs = `${url}/api/docs/`;
  if (process.stdout.isTTY) {
    console.log(
      `\n  ${chalk.bold('Midscene Connect')}\n  ${chalk.bold.cyan(url)}\n`,
    );
    console.log(`  ${chalk.dim('Docs     ')}${chalk.underline(docs)}`);
    console.log(
      `  ${chalk.dim('Token    ')}${token ? chalk.yellow(token) : chalk.dim('Not required on localhost')}`,
    );
  } else {
    console.log(`Connect URL: ${url}`);
    console.log(`API docs: ${docs}`);
    console.log(`Connect token: ${token ?? 'not required (loopback)'}`);
  }
}
