import { Command } from 'commander';
import { initMsgraphEnv } from './env.js';
import { MsgraphError } from './errors.js';
import { registerAuthGroup } from './groups/auth.js';
import { registerCalendarGroup } from './groups/calendar.js';
import { registerDriveGroup } from './groups/drive.js';
import { registerGraphGroup } from './groups/graph.js';
import { registerMailGroup } from './groups/mail.js';
import { registerMeGroup } from './groups/me.js';
import { registerMeetingsGroup } from './groups/meetings.js';
import { registerOnenoteGroup } from './groups/onenote.js';
import { registerPeopleGroup } from './groups/people.js';
import { registerPlannerGroup } from './groups/planner.js';
import { registerSearchGroup } from './groups/search.js';
import { registerSharepointGroup } from './groups/sharepoint.js';
import { registerTeamsGroup } from './groups/teams.js';
import { registerTodoGroup } from './groups/todo.js';
import { reportError } from './output.js';

/**
 * `codemie msgraph`: Microsoft 365 through the Graph API. Each group registers its own subcommands, shapers and
 * declarations; this assembles the command and resolves the run's environment once, before any subcommand runs.
 */
export function createMsgraphCommand(): Command {
  const cmd = new Command('msgraph');

  cmd.description('Work with Microsoft 365 (mail, calendar, Teams, meetings, people, OneDrive, SharePoint, OneNote, Planner, To Do) through the Graph API');

  cmd.hook('preAction', (_thisCommand, actionCommand) => {
    try {
      initMsgraphEnv();
    } catch (error) {
      if (!(error instanceof MsgraphError)) throw error;
      // Same contract as a failing action: one stderr line, or the error document on stdout with --json.
      process.exit(reportError(error, actionCommand.opts().json === true));
    }
  });

  registerAuthGroup(cmd);
  registerMeGroup(cmd);
  registerMailGroup(cmd);
  registerCalendarGroup(cmd);
  registerPeopleGroup(cmd);
  registerMeetingsGroup(cmd);
  registerTeamsGroup(cmd);
  registerDriveGroup(cmd);
  registerSharepointGroup(cmd);
  registerOnenoteGroup(cmd);
  registerPlannerGroup(cmd);
  registerTodoGroup(cmd);
  registerSearchGroup(cmd);
  registerGraphGroup(cmd);

  return cmd;
}
