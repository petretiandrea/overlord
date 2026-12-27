/** Where each integration stands, as the numbered steps a card shows. `current` is the step to do next. */
export interface IntegrationSteps {
  labels: readonly string[];
  /** Index of the step to do next; equal to the number of labels when everything is done. */
  current: number;
}

const done = (labels: readonly string[]): IntegrationSteps => ({ labels, current: labels.length });

export function deviceCodeSteps(state: {
  connected: boolean;
  loginRunning: boolean;
  codeShown: boolean;
}): IntegrationSteps {
  const labels = ["Start the login", "Enter the code", "Connected"];
  if (state.connected) return done(labels);
  return { labels, current: state.loginRunning && state.codeShown ? 1 : 0 };
}

export function tokenSteps(state: { connected: boolean }): IntegrationSteps {
  const labels = ["Create a token", "Paste it", "Connected"];
  return state.connected ? done(labels) : { labels, current: 0 };
}

export function githubSteps(state: {
  appCreated: boolean;
  accessVerified: boolean;
}): IntegrationSteps {
  const labels = ["Create the app", "Install on repositories", "Connected"];
  if (!state.appCreated) return { labels, current: 0 };
  return state.accessVerified ? done(labels) : { labels, current: 1 };
}

export function linearSteps(state: {
  publicUrl: boolean;
  credentialsSaved: boolean;
  installed: boolean;
}): IntegrationSteps {
  const labels = ["Public address", "Create the app", "Paste credentials", "Install", "Connected"];
  if (state.installed) return done(labels);
  if (state.credentialsSaved) return { labels, current: 3 };
  return { labels, current: state.publicUrl ? 1 : 0 };
}
