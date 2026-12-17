// macOS process identity only. Trust still requires the connector's codesign check.
#include <libproc.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/proc.h>

extern int csops(pid_t, unsigned int, void *, size_t);
enum { status_op = 0, cdhash_op = 5, valid = 1, adhoc = 2 };

static bool inspect(pid_t pid) {
    struct proc_bsdinfo info;
    unsigned int flags = 0;
    unsigned char hash[20];
    char path[PROC_PIDPATHINFO_MAXSIZE] = {0};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)
        || info.pbi_uid != getuid() || info.pbi_pid != (unsigned)pid
        || (info.pbi_flags & PROC_FLAG_INEXIT) || info.pbi_status == SZOMB)
        return false;
    if (csops(pid, status_op, &flags, sizeof(flags)) || !(flags & valid) || (flags & adhoc)
        || csops(pid, cdhash_op, hash, sizeof(hash)))
        return false;
    proc_pidpath(pid, path, sizeof(path));
    const char *suffix = "/claude.app/Contents/MacOS/claude";
    size_t n = strlen(path), m = strlen(suffix);
    printf("%d %llu.%06llu ", pid, info.pbi_start_tvsec, info.pbi_start_tvusec);
    for (size_t i = 0; i < sizeof(hash); ++i) printf("%02x", hash[i]);
    printf(" %d\n", n >= m && !strcmp(path + n - m, suffix));
    return true;
}

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    char *end;
    long pid = strtol(argv[1], &end, 10);
    return *end || pid <= 1 || pid > 99999 || !inspect((pid_t)pid);
}
