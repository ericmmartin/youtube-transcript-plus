// npm-check-updates config. Mirrors the ignore rules in .github/dependabot.yml.
module.exports = {
  // typescript-eslint caps its supported TypeScript range, so TS majors can't
  // land until it catches up.
  reject: ['typescript'],
};
