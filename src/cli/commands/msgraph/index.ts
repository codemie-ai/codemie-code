import { Command } from 'commander';
import { initMsgraphEnv } from './env.js';
import { MsgraphError, formatErrorLine } from './errors.js';
import { registerAuthGroup } from './groups/auth.js';
import { registerCalendarGroup } from './groups/calendar.js';
import { registerGraphGroup } from './groups/graph.js';
import { registerMailGroup } from './groups/mail.js';
import { registerMeGroup } from './groups/me.js';
import { registerMeetingsGroup } from './groups/meetings.js';
import { registerPeopleGroup } from './groups/people.js';
import { registerSearchGroup } from './groups/search.js';
import { registerTeamsGroup } from './groups/teams.js';

/**
 * `codemie msgraph`: Microsoft 365 through the Graph API. The groups are added by the tasks that own them; this
 * assembles the command and resolves the run's environment once, before any subcommand runs.
 */
export function createMsgraphCommand(): Command {
  const cmd = new Command('msgraph');

  cmd.description('Work with Microsoft 365 (mail, calendar, Teams, meetings, people) through the Graph API');

  cmd.hook('preAction', () => {
    try {
      initMsgraphEnv();
    } catch (error) {
      if (!(error instanceof MsgraphError)) throw error;
      process.stderr.write(`${formatErrorLine(error)}\n`);
      process.exit(error.exitCode);
    }
  });

  registerAuthGroup(cmd);
  registerMeGroup(cmd);
  registerMailGroup(cmd);
  registerCalendarGroup(cmd);
  registerPeopleGroup(cmd);
  registerMeetingsGroup(cmd);
  registerTeamsGroup(cmd);
  registerSearchGroup(cmd);
  registerGraphGroup(cmd);

  return cmd;
}
