/**
 * The environment a `git` child runs with when it must operate on *this* `cwd`'s
 * repository.
 *
 * An outer git process sets these variables to redirect every inner git to
 * itself: a hook (husky pre-commit exports `GIT_DIR` and `GIT_INDEX_FILE`) or an
 * editor wrapper would otherwise make the command act on that outer repository
 * instead of the directory the caller passed. Stripping them pins every run to
 * its own `cwd`.
 *
 * Kept in one place so the branch a host displays and the branch a model is
 * told about cannot disagree: both call this. Use it for every git child whose
 * subject is a checkout the caller named — a branch read, a `rev-parse`, a
 * search backend deciding whether to hand off to `git grep`, and also the
 * commands that *modify* such a checkout (`reset --hard`, `clean`, `pull`).
 * Those are the ones where inheriting a redirect hurts most: with `GIT_DIR`
 * pointing elsewhere, `git -C <package> reset --hard` rewinds and rewrites the
 * outer repository's working tree, and `git -C <package> clean -fdx` deletes
 * that tree's files.
 *
 * The one thing this is not for is a command whose subject is a *new* directory
 * it creates itself (`git clone <src> <dest>`): there is no ambient repository
 * to be confused with, and `GIT_DIR` does not apply.
 */

/** Variables that make a child `git` operate on a repository other than its `cwd`. */
const GIT_REDIRECT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	// Not a redirect: it truncates the upward discovery, so a subdirectory of a
	// repository answers "not a git repository". The caller already passes the
	// directory it means, so this can only make the answer wrong.
	"GIT_CEILING_DIRECTORIES",
] as const;

/** A copy of the environment with git's repository-redirect variables removed. */
export function gitRunEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of GIT_REDIRECT_ENV_KEYS) delete env[key];
	return env;
}
