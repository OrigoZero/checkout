import * as core from '@actions/core'
import * as coreCommand from '@actions/core/lib/command'
import * as gitSourceProvider from './git-source-provider'
import * as inputHelper from './input-helper'
import * as jobEnd from './job-end'
import * as path from 'path'
import * as stateHelper from './state-helper'

async function run(): Promise<void> {
  try {
    const job = await jobEnd.begin()
    if (job) {
      stateHelper.setJob(job)
    }
  } catch (error) {
    core.warning(
      `The job was given no temporary folder of its own: ${(error as any)?.message ?? error}`
    )
  }

  try {
    const sourceSettings = await inputHelper.getInputs()

    try {
      // Register problem matcher
      coreCommand.issueCommand(
        'add-matcher',
        {},
        path.join(__dirname, 'problem-matcher.json')
      )

      // Get sources
      await gitSourceProvider.getSource(sourceSettings)
      core.setOutput('ref', sourceSettings.ref)
    } finally {
      // Unregister problem matcher
      coreCommand.issueCommand('remove-matcher', {owner: 'checkout-git'}, '')
    }
  } catch (error) {
    core.setFailed(`${(error as any)?.message ?? error}`)
  }
}

async function cleanup(): Promise<void> {
  try {
    if (stateHelper.StartedJob) {
      await jobEnd.finish(stateHelper.StartedJob)
    }
  } catch (error) {
    core.warning(`${(error as any)?.message ?? error}`)
  }

  try {
    await gitSourceProvider.cleanup(stateHelper.RepositoryPath)
  } catch (error) {
    core.warning(`${(error as any)?.message ?? error}`)
  }
}

// The keeper of a job, started by its main action
const kept = jobEnd.keeperOf()
if (kept) {
  jobEnd.keep(kept.job, kept.worker)
}
// Main
else if (!stateHelper.IsPost) {
  run()
}
// Post
else {
  cleanup()
}
