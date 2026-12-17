// macOS process identity only. Trust still requires the connector's codesign check.
#include <libproc.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/proc.h>

extern int csops(pid_t, unsigned int, void *, size_t);
enum { status_op = 0, cdhash_op = 5, valid = 1, adhoc = 2 };

static void inspect(pid_t pid) {
    struct proc_bsdinfo info;
    unsigned int flags = 0;
    unsigned char hash[20];
    char path[PROC_PIDPATHINFO_MAXSIZE] = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) {
        printf("%d %s\n", pid, errno == ESRCH ? "inactive" : "inspection_failed");
        return;
    }
    if ((info.pbi_flags & PROC_FLAG_INEXIT) || info.pbi_status == SZOMB) {
        printf("%d inactive\n", pid);
        return;
    }
    if (info.pbi_uid != getuid() || info.pbi_pid != (unsigned)pid
        || csops(pid, status_op, &flags, sizeof(flags)) || !(flags & valid) || (flags & adhoc)
        || csops(pid, cdhash_op, hash, sizeof(hash))) {
        printf("%d unverified\n", pid);
        return;
    }
    proc_pidpath(pid, path, sizeof(path));
    const char *suffix = "/claude.app/Contents/MacOS/claude";
    size_t n = strlen(path), m = strlen(suffix);
    printf("%d %llu.%06llu ", pid, info.pbi_start_tvsec, info.pbi_start_tvusec);
    for (size_t i = 0; i < sizeof(hash); ++i) printf("%02x", hash[i]);
    printf(" %d\n", n >= m && !strcmp(path + n - m, suffix));
}

int main(int argc, char **argv) {
    if (argc < 2 || argc > 65) return 1;
    for (int i = 1; i < argc; ++i) {
        char *end;
        long pid = strtol(argv[i], &end, 10);
        if (*end || pid <= 1 || pid > 99999) return 1;
        inspect((pid_t)pid);
    }
    return 0;
}
