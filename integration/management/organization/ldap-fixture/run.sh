#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

# Limit CLI calls as well as guest runtime. Cleanup uses the same pinned endpoint.
bounded() {
    perl -e 'alarm shift @ARGV; exec @ARGV or exit 127' "$@"
}

management=integration/management
test_file=$management/organization-ldap-fixture.test.mjs
prefix=$(git rev-parse --show-prefix 2>/dev/null) || fail 'Run from the repository root.'
[ -z "$prefix" ] || fail 'Run from the repository root.'

if [ -n "${DOCKER_CONTEXT:-}" ] || [ -z "${DOCKER_HOST:-}" ]; then
    endpoint=$(bounded 10 docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) ||
        fail 'Cannot resolve Docker context.'
else
    endpoint=$DOCKER_HOST
fi
case "$endpoint" in
    unix:///*) socket=${endpoint#unix://} ;;
    *) fail 'A local Docker Unix socket is required.' ;;
esac
socket=$(perl -MCwd=abs_path -e '
    my $path = abs_path($ARGV[0]);
    exit 1 unless defined $path && -S $path && -O $path && $path !~ /[[:cntrl:]]/;
    print $path;
' "$socket" 2>/dev/null) || fail 'A user-owned Docker Unix socket is required.'
endpoint=unix://$socket
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH

image=$(bounded 10 docker --host "$endpoint" image inspect --format '{{.Id}}' rete-ldap-guest:local-880 2>/dev/null) ||
    fail 'Prepared LDAP fixture image is unavailable.'
case "$image" in
    sha256:*) digest=${image#sha256:} ;;
    *) fail 'Invalid local image ID.' ;;
esac
case "$digest" in
    *[!0123456789abcdef]*) fail 'Invalid local image ID.' ;;
esac
[ "${#digest}" -eq 64 ] || fail 'Invalid local image ID.'

umask 077
tmp_root=$(CDPATH= cd "${TMPDIR:-/tmp}" && pwd -P) || fail 'Cannot resolve temporary directory.'
case "$tmp_root" in
    /*) ;;
    *) fail 'Invalid temporary directory.' ;;
esac
perl -e '
    my $path = shift;
    exit 1 if $path =~ /[,"[:cntrl:]]/;
    while (1) {
        my @info = lstat $path;
        exit 1 unless @info && -d _ && ($info[4] == $> || $info[4] == 0)
            && (!($info[2] & 0022) || ($info[2] & 01000));
        last if $path eq "/";
        $path =~ s{/[^/]+\z}{};
        $path = "/" if $path eq "";
    }
' "$tmp_root" || fail 'Temporary directory is unsafe.'
stage=$(mktemp -d "${tmp_root%/}/rete-ldap-launch.XXXXXXXX") || fail 'Cannot create source staging directory.'
perl -e '
    my @info = lstat $ARGV[0];
    exit 1 unless @info && !-l _ && -d _ && $info[4] == $> && ($info[2] & 07777) == 0700;
' "$stage" || fail 'Staging directory is not private.'

cleanup() {
    if container=$(perl -e '
        my $path = shift;
        exit 1 if -l $path || !-f _ || !-O _;
        open my $file, "<", $path or exit 1;
        my $length = read $file, my $id, 66;
        exit 1 unless defined $length && $id =~ /\A([0-9a-f]{64})\n?\z/;
        print $1;
    ' "$stage/owned.cid" 2>/dev/null); then
        bounded 10 docker --host "$endpoint" rm -f "$container" >/dev/null 2>&1 || :
    fi
    rm -rf "$stage"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

stage_sources() {
    perl -MFcntl=:DEFAULT -MFile::Copy=copy -MDigest::SHA -e '
        sub private_directory {
            my ($path) = @_;
            my @info = lstat $path;
            die unless @info && -d _ && $info[4] == $> && ($info[2] & 07777) == 0700;
        }

        my ($stage, $management) = @ARGV;
        my $source = "$stage/source";
        private_directory($stage);
        mkdir $source, 0700 or die;
        private_directory($source);
        while (my $module = <STDIN>) {
            chomp $module;
            my $path = "$management/$module";
            my @components = split m{/}, $path;
            pop @components;
            my $parent = "";
            for my $component (@components) {
                $parent .= length($parent) ? "/$component" : $component;
                my @info = lstat $parent;
                die unless @info && -d _;
                my $target = "$source/$parent";
                unless (-d $target) {
                    mkdir $target, 0700 or die;
                }
                private_directory($target);
            }
            my @before = lstat $path;
            die unless @before && -f _ && $before[4] == $> && !($before[2] & 0022);
            sysopen my $input, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK or die;
            my @input = stat $input;
            die unless @input && -f _ && $input[4] == $> && !($input[2] & 0022)
                && $input[0] == $before[0] && $input[1] == $before[1];

            my $target = "$source/$path";
            sysopen my $output, $target, O_RDWR | O_CREAT | O_EXCL, 0600 or die;
            copy($input, $output) or die;
            seek($input, 0, 0) && seek($output, 0, 0) or die;
            my @output = lstat $target;
            die unless @output && -f _ && $output[4] == $> && ($output[2] & 07777) == 0600;
            die unless Digest::SHA->new(256)->addfile($input)->hexdigest
                eq Digest::SHA->new(256)->addfile($output)->hexdigest;
            close $output or die;
            close $input or die;
        }
    ' "$stage" "$management" <<'MODULES'
organization-ldap-fixture.test.mjs
organization/access.mjs
organization/directory-normalize.mjs
organization/directory.mjs
organization/session.mjs
organization/directory-storage/catalog.mjs
organization/directory-storage/index.mjs
organization/directory-storage/refresh.mjs
organization/directory-storage/sqlite.mjs
organization/ldap-fixture/certificate.mjs
organization/ldap-fixture/guard.mjs
organization/ldap-fixture/guard.test.mjs
organization/ldap-fixture/guest.mjs
organization/ldap-fixture/live-access.mjs
organization/ldap-fixture/live.mjs
organization/ldap-fixture/parser.mjs
organization/ldap-fixture/provider.mjs
organization/ldap-fixture/source.mjs
registry/features.mjs
registry/policy-observation.mjs
registry/preflight.mjs
registry/relay-observation-input.mjs
registry/report-write.mjs
registry/trust-rollout-config.mjs
registry/validation.mjs
registry/view-only-observation.mjs
MODULES
}

stage_sources 2>/dev/null || fail 'Cannot stage declared fixture sources.'
bounded 120 docker --host "$endpoint" run --rm --cidfile "$stage/owned.cid" \
    --pull never --network none --cap-drop ALL --security-opt no-new-privileges \
    --read-only --user 1000:1000 --pids-limit 64 --memory 768m --memory-swap 768m \
    --ulimit core=0:0 --no-healthcheck --log-driver none \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=96m \
    --env HOME=/tmp --env LC_ALL=C --env RETE_LDAP_LAB=local-only \
    --mount "type=bind,source=$stage/source,target=/workspace,readonly" \
    --workdir /workspace --entrypoint /usr/local/bin/node "$image" \
    --test --test-reporter=tap "$test_file" >"$stage/test.tap" 2>"$stage/test.stderr" ||
    fail 'LDAP fixture run failed or timed out.'

LC_ALL=C awk '
    /^(not )?ok [0-9]+ - isolated LDAPS refresh persists only current provisioned permissions([[:space:]]|$)/ {
        outcomes++
        if ($0 ~ /^ok [0-9]+ - isolated LDAPS refresh persists only current provisioned permissions[[:blank:]]*$/)
            passes++
    }
    END { exit !(outcomes == 1 && passes == 1) }
' "$stage/test.tap" >/dev/null 2>&1 || fail 'LDAP fixture did not report one live test pass.'
printf '%s\n' 'LDAP fixture tests passed.'
