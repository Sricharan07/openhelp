import { after } from 'node:test';

const inheritedUserData = process.env.OPENHELP_TEST_USERDATA;

after(() => {
  if (inheritedUserData === undefined) delete process.env.OPENHELP_TEST_USERDATA;
  else process.env.OPENHELP_TEST_USERDATA = inheritedUserData;
});

// The explicit runner override takes precedence over an Electron getPath mock.
export function pinTestUserData(directory) {
  process.env.OPENHELP_TEST_USERDATA = directory;
}
