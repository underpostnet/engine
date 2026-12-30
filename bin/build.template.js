#! /usr/bin/env node

import { Command } from 'commander';
import fs from 'fs-extra';
import dotenv from 'dotenv';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { buildTemplate, updatePrivateTemplateRepo } from 'underpost/server/runtime/conf';

if (fs.existsSync('./engine-private/conf/dd-cron/.env.production'))
  dotenv.config({ path: `./engine-private/conf/dd-cron/.env.production`, override: true });
else dotenv.config();

const logger = loggerFactory(import.meta);

const program = new Command();

program
  .name('build.template')
  .description('Rebuild the standalone pwa-microservices-template from scratch out of the engine source tree.')
  .argument('[src-path]', 'Engine source root to sync from.', './')
  .argument('[to-path]', 'Template output path.', '../pwa-microservices-template')
  .option(
    '--source-sync',
    'Push the template to its private repository (pwa-microservices-template-private): a Git write to that private repository only.',
    false,
  )
  .option('--no-clone', 'Fail instead of cloning when the template checkout is missing or foreign.')
  .action(async (srcPath, toPath, options) => {
    try {
      if (options.sourceSync) return await updatePrivateTemplateRepo();
      await buildTemplate({
        srcPath: srcPath.replaceAll(`'`, ''),
        toPath: toPath.replaceAll(`'`, ''),
        noClone: options.clone === false,
      });
    } catch (error) {
      logger.error(error, error.stack);
      process.exit(1);
    }
  });

await program.parseAsync();
