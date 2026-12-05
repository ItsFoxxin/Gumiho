import path from 'node:path';
export const membershipPathsFor = membershipFile => {
  const directory = path.dirname(membershipFile);
  return { directory, lockFile: path.join(directory, '.gumiho-membership.lock'),
    intentFile: path.join(directory, '.gumiho-membership.intent.json'),
    markerFile: path.join(directory, '.gumiho-membership.identity.json') };
};
