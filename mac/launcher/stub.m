// Sift.app launcher stub (docs/SPEC.md §13.3; from docs/spikes/shell/make_launcher.py). Owner: P14.
//
// This binary contains NO paths. Every install (release tarball, git clone) shares the same signed bundle:
//
//   1. read ~/Library/Application Support/Sift/launch-target: one line, the absolute path of an install's
//      scripts/run.sh (written by scripts/setup.sh);
//   2. ask that script how to start Python (`run.sh --print-launch-config`: key=value lines python, libpython,
//      cwd, pythonpath, path), so run.sh stays the single source of truth for the environment;
//   3. run CPython IN THIS PROCESS (dlopen libpython + Py_BytesMain, argv[0] = the venv's python, so CPython
//      finds pyvenv.cfg and activates the venv). The process's main executable stays Sift.app/Contents/MacOS/Sift,
//      so the Dock and menu bar say "Sift", NSBundle.mainBundle is local.sift.app, and macOS privacy prompts and
//      grants (TCC) name Sift, keyed to this bundle's signature, which does not change when the app files update;
//   4. if in-process start is impossible (no shared libpython, unexpected config), exec run.sh instead: Sift still
//      runs, but macOS then shows it as "python".
//
// Build: mac/launcher/make_launcher.py (clang from the Command Line Tools; CI builds it once per release).
// Errors are printed on stderr and, when started from Finder, shown in a dialog (set SIFT_LAUNCHER_NO_ALERT=1 to
// suppress dialogs, e.g. in tests).

#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <pwd.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define TARGET_REL "/Library/Application Support/Sift/launch-target"
#define CONFIG_MAX 16384
#define SETUP_HINT "Open Terminal and run:\n\ncurl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash"

static void alert(const char *title, const char *message) {
    fprintf(stderr, "Sift: %s %s\n", title, message);
    const char *quiet = getenv("SIFT_LAUNCHER_NO_ALERT");
    if (quiet && *quiet && strcmp(quiet, "0") != 0) return;
    CFStringRef t = CFStringCreateWithCString(NULL, title, kCFStringEncodingUTF8);
    CFStringRef m = CFStringCreateWithCString(NULL, message, kCFStringEncodingUTF8);
    CFOptionFlags response = 0;
    CFUserNotificationDisplayAlert(0, kCFUserNotificationStopAlertLevel, NULL, NULL, NULL,
                                   t ? t : CFSTR("Sift"), m ? m : CFSTR(""), CFSTR("OK"), NULL, NULL, &response);
    if (t) CFRelease(t);
    if (m) CFRelease(m);
}

static const char *home_dir(void) {
    const char *h = getenv("HOME");
    if (h && h[0] == '/') return h;
    struct passwd *pw = getpwuid(getuid());
    return (pw && pw->pw_dir && pw->pw_dir[0] == '/') ? pw->pw_dir : NULL;
}

static void rstrip(char *s) {
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = '\0';
}

static int is_regular_file(const char *p) {
    struct stat st;
    return p && p[0] == '/' && stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

// Reads the launch target into out (PATH_MAX bytes). 0 on success.
static int read_launch_target(char *out) {
    const char *home = home_dir();
    if (!home) return -1;
    char file[PATH_MAX];
    if (snprintf(file, sizeof file, "%s%s", home, TARGET_REL) >= (int)sizeof file) return -1;
    FILE *f = fopen(file, "r");
    if (!f) return -1;
    char *ok = fgets(out, PATH_MAX, f);
    fclose(f);
    if (!ok) return -1;
    rstrip(out);
    return is_regular_file(out) ? 0 : -2;
}

// Runs `/bin/bash <target> --print-launch-config` and captures its stdout. 0 on success.
static int launch_config(const char *target, char *buf, size_t cap) {
    int fds[2];
    if (pipe(fds) != 0) return -1;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, fds[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, fds[0]);
    posix_spawn_file_actions_addclose(&fa, fds[1]);
    char *args[] = {"/bin/bash", (char *)target, "--print-launch-config", NULL};
    pid_t pid = 0;
    int rc = posix_spawn(&pid, "/bin/bash", &fa, NULL, args, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(fds[1]);
    if (rc != 0) { close(fds[0]); return -1; }
    size_t n = 0;
    for (;;) {
        if (n + 1 >= cap) break;
        ssize_t r = read(fds[0], buf + n, cap - 1 - n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        n += (size_t)r;
    }
    buf[n] = '\0';
    close(fds[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : -1;
}

// Finds "key=value" on its own line in cfg; returns a pointer into cfg (lines are NUL-terminated in place).
static const char *config_value(char *const *lines, int count, const char *key) {
    size_t k = strlen(key);
    for (int i = 0; i < count; i++)
        if (strncmp(lines[i], key, k) == 0 && lines[i][k] == '=') return lines[i] + k + 1;
    return NULL;
}

static int is_psn(const char *a) { return strncmp(a, "-psn_", 5) == 0; }   // legacy Finder process-serial arg

static int exec_run_sh(const char *target, int argc, char **argv) {
    char **args = calloc((size_t)argc + 3, sizeof(char *));
    if (!args) return 70;
    int n = 0;
    args[n++] = "/bin/bash";
    args[n++] = (char *)target;
    for (int i = 1; i < argc; i++)
        if (!is_psn(argv[i])) args[n++] = argv[i];
    args[n] = NULL;
    execv("/bin/bash", args);
    alert("Sift could not start.", strerror(errno));
    return 71;
}

int main(int argc, char **argv) {
    char target[PATH_MAX];
    int t = read_launch_target(target);
    if (t != 0) {
        alert("Sift isn't set up on this Mac yet.",
              t == -2 ? "The Sift folder it was installed from has moved or was deleted. " SETUP_HINT : SETUP_HINT);
        return 1;
    }

    static char cfg[CONFIG_MAX];
    if (launch_config(target, cfg, sizeof cfg) != 0) {
        // run.sh refused (for example: setup did not finish). Let it explain itself on stderr / in its own words.
        return exec_run_sh(target, argc, argv);
    }
    char *lines[64];
    int count = 0;
    for (char *save = NULL, *line = strtok_r(cfg, "\n", &save); line && count < 64; line = strtok_r(NULL, "\n", &save))
        lines[count++] = line;
    const char *python = config_value(lines, count, "python");
    const char *libpython = config_value(lines, count, "libpython");
    const char *cwd = config_value(lines, count, "cwd");
    const char *pythonpath = config_value(lines, count, "pythonpath");
    const char *path = config_value(lines, count, "path");
    if (!python || access(python, X_OK) != 0 || !libpython || !is_regular_file(libpython) || !cwd || cwd[0] != '/')
        return exec_run_sh(target, argc, argv);

    void *h = dlopen(libpython, RTLD_NOW | RTLD_GLOBAL);
    if (!h) {
        fprintf(stderr, "Sift: cannot load %s: %s; starting through run.sh\n", libpython, dlerror());
        return exec_run_sh(target, argc, argv);
    }
    int (*py_main)(int, char **) = (int (*)(int, char **))dlsym(h, "Py_BytesMain");
    if (!py_main) return exec_run_sh(target, argc, argv);

    // The same environment run.sh would set up (Finder starts apps with cwd=/ and a minimal PATH).
    if (chdir(cwd) != 0) return exec_run_sh(target, argc, argv);
    if (path && *path) setenv("PATH", path, 1);
    if (pythonpath && *pythonpath) setenv("PYTHONPATH", pythonpath, 1); else unsetenv("PYTHONPATH");
    unsetenv("PYTHONHOME");
    unsetenv("__PYVENV_LAUNCHER__");
    setenv("PYTHONUNBUFFERED", "1", 1);

    char **args = calloc((size_t)argc + 4, sizeof(char *));
    if (!args) return 70;
    int n = 0;
    args[n++] = (char *)python;          // CPython derives sys.executable and the venv from argv[0]
    args[n++] = "-m";
    args[n++] = "sift";
    for (int i = 1; i < argc; i++)
        if (!is_psn(argv[i])) args[n++] = argv[i];
    args[n] = NULL;
    int rc = py_main(n, args);
    if (rc != 0) {
        char msg[512];
        snprintf(msg, sizeof msg, "Sift stopped unexpectedly (exit code %d). Details are in "
                 "~/Library/Logs/Sift/sift.log. To see errors, run %s in Terminal.", rc, target);
        alert("Sift stopped.", msg);
    }
    return rc;
}
