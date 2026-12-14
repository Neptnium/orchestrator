#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/* The Bookworm headers predate ABI 3. This is the kernel UAPI flag. */
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

#define EXEC LANDLOCK_ACCESS_FS_EXECUTE
#define READ LANDLOCK_ACCESS_FS_READ_FILE
#define READ_TREE (READ | LANDLOCK_ACCESS_FS_READ_DIR)
#define WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define HOME_ACCESS (READ_TREE | WRITE | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
    LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
    LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_REFER)
#define HANDLED ((1ULL << 15) - 1)

#define NODE "/usr/local/bin/node"
#define RUNNER "/opt/runner/runner.mjs"
#define GUARD "/opt/runner/orch-agent-confine"
#define CLAUDE "/opt/runner/claude"
#define PACKAGES "/opt/agent-cli"

static void fail(const char *operation) {
    perror(operation);
    exit(125);
}

#if defined(__x86_64__)
#define EXPECTED_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define EXPECTED_ARCH AUDIT_ARCH_AARCH64
#else
#error "Unsupported agent host architecture"
#endif

#define DENY_CALL(number) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, number, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

/* A native process cannot inspect its peers through process memory syscalls. */
static void seal_process_memory(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, EXPECTED_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        /* Reject x32 syscall numbers on an x86-64 kernel. */
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 1U << 30, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        DENY_CALL(SYS_ptrace),
        DENY_CALL(SYS_process_vm_readv),
        DENY_CALL(SYS_process_vm_writev),
        DENY_CALL(SYS_pidfd_getfd),
        DENY_CALL(SYS_kcmp),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {
        .len = sizeof(filter) / sizeof(*filter), .filter = filter,
    };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) < 0)
        fail("seal agent process memory");
}

static void allow(int rules, const char *path, uint64_t access, int optional) {
    int file = open(path, O_PATH | O_CLOEXEC);
    if (file < 0 && optional && errno == ENOENT) return;
    if (file < 0) fail("open confinement path");
    struct landlock_path_beneath_attr rule = {
        .allowed_access = access, .parent_fd = file,
    };
    if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0)
        fail("install confinement rule");
    close(file);
}

static void confine(const char *home, int native) {
    struct landlock_ruleset_attr ruleset = { .handled_access_fs = HANDLED };
    int rules = syscall(SYS_landlock_create_ruleset, &ruleset, sizeof(ruleset), 0);
    if (rules < 0) fail("create confinement ruleset");

    allow(rules, home, HOME_ACCESS, 0);
    allow(rules, "/usr/lib", READ_TREE, 0);
    allow(rules, "/etc/ssl", READ_TREE, 0);
    allow(rules, "/usr/share/zoneinfo", READ_TREE, 1);
    const char *system_files[] = {
        "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/passwd",
        "/etc/group", "/etc/localtime", "/etc/ld.so.cache", "/proc/cpuinfo",
        "/proc/meminfo", "/proc/self/status", "/proc/self/maps",
        "/dev/urandom", "/dev/random",
    };
    for (size_t i = 0; i < sizeof(system_files) / sizeof(*system_files); ++i)
        allow(rules, system_files[i], READ, 1);
    allow(rules, "/dev/null", READ | WRITE, 0);
    allow(rules, "/lib64/ld-linux-x86-64.so.2", READ | EXEC, 1);
    allow(rules, "/lib/ld-linux-aarch64.so.1", READ | EXEC, 1);
    if (native) {
        allow(rules, CLAUDE, READ | EXEC, 0);
    } else {
        allow(rules, NODE, READ | EXEC, 0);
        allow(rules, GUARD, READ | EXEC, 0);
        allow(rules, CLAUDE, READ | EXEC, 0);
        allow(rules, RUNNER, READ, 0);
        allow(rules, PACKAGES, READ_TREE, 0);
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
        syscall(SYS_landlock_restrict_self, rules, 0) < 0)
        fail("enter agent confinement");
    close(rules);
    seal_process_memory();
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--probe") == 0) {
        long version = syscall(SYS_landlock_create_ruleset, NULL, 0,
            LANDLOCK_CREATE_RULESET_VERSION);
        if (version < 3) {
            fputs("Linux Landlock ABI 3 is unavailable\n", stderr);
            return 125;
        }
        struct landlock_ruleset_attr probe = { .handled_access_fs = HANDLED };
        int rules = syscall(SYS_landlock_create_ruleset, &probe, sizeof(probe), 0);
        if (rules < 0 || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
            syscall(SYS_landlock_restrict_self, rules, 0) < 0) return 125;
        close(rules);
        seal_process_memory();
        return 0;
    }
    const char *home = getenv("HOME");
    struct stat status;
    if (!home || strncmp(home, "/tmp/orch-agent-host-", 21) != 0 ||
        !home[21] || strchr(home + 21, '/') ||
        lstat(home, &status) < 0 || !S_ISDIR(status.st_mode) ||
        status.st_uid != getuid() || (status.st_mode & 077) != 0 ||
        chdir(home) != 0) {
        fputs("Agent confinement requires a private turn home\n", stderr);
        return 125;
    }
    int native = getenv("ORCH_AGENT_HOST_NATIVE") != NULL;
    confine(home, native);
    if (native) {
        argv[0] = (char *) CLAUDE;
        execv(CLAUDE, argv);
    } else {
        setenv("ORCH_AGENT_HOST_NATIVE", "1", 1);
        char *const child[] = { (char *) NODE, (char *) RUNNER, NULL };
        execv(NODE, child);
    }
    fail("launch confined agent");
}
