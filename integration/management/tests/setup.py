#!/usr/bin/env python3
"""Generate isolated TLS and OIDC fixtures for local management tests."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess


def openssl(*args):
    return subprocess.run(
        ["openssl", *args],
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ).stdout


def certificate(name, san=None):
    openssl(
        "req", "-new", "-newkey", "rsa:2048", "-nodes",
        "-keyout", f"{name}.key", "-out", f"{name}.csr", "-subj", f"/CN={name}",
    )
    usage = f"serverAuth\nsubjectAltName={san}" if san else "clientAuth"
    Path(f"{name}.ext").write_text(
        "basicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid:always\n"
        f"extendedKeyUsage={usage}\n",
        encoding="ascii",
    )
    openssl(
        "x509", "-req", "-in", f"{name}.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
        "-CAcreateserial", "-days", "1", "-out", f"{name}.pem", "-extfile", f"{name}.ext",
    )
    return hashlib.sha256(openssl("x509", "-in", f"{name}.pem", "-outform", "DER")).hexdigest()


def write_config(name, config):
    with Path(f"{name}.json").open("x", encoding="utf-8") as output:
        json.dump(config, output, ensure_ascii=False, indent=2)
        output.write("\n")


def generate(directory, console_fixture=False):
    def path(name):
        return str(directory / name)

    openssl(
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key",
        "-out", "ca.pem", "-days", "2", "-subj", "/CN=Rete Local Validation",
        "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign",
        "-addext", "subjectKeyIdentifier=hash",
    )
    certificate("server", "DNS:console.localhost,IP:127.0.0.1")
    certificate("provider", "DNS:localhost")
    fingerprints = {name: certificate(name) for name in ("pc1", "pc2", "other", "rotated")}

    if console_fixture:
        origin = "https://console.localhost:30443"
        report_port = 30444
        issuer = "https://localhost:30449"
    else:
        origin = "https://console.localhost:9443"
        report_port = 9444
        issuer = "https://localhost:9445"
    oidc = dict(
        issuer=issuer,
        clientId="test-console",
        clientSecret=secrets.token_urlsafe(32),
    )
    provider = {
        **oidc, "cert": path("provider.pem"), "key": path("provider.key"),
        "redirectUri": f"{origin}/auth/callback",
    }
    if console_fixture:
        provider["testConsoleFixture"] = True
    write_config("provider", provider)
    members = [
        dict(issuer=oidc["issuer"], subject="u1", id="m1", label="admin",
             role="admin", sites=["s1", "s2"]),
        dict(issuer=oidc["issuer"], subject="u2", id="m2", label="viewer",
             role="viewer", sites=["s1"]),
    ]
    if console_fixture:
        members.append(dict(
            issuer=oidc["issuer"], subject="u3", id="m3", label="Second QA",
            role="admin", sites=["s1", "s2"],
        ))
    write_config("server", dict(
        origin=origin,
        reportPort=report_port,
        tls=dict(cert=path("server.pem"), key=path("server.key"), deviceCa=path("ca.pem")),
        db=path("fleet.sqlite"),
        ui=path("ui"),
        organization=dict(id="a", label="Rete 검증 조직"),
        oidc={**oidc, "ca": path("ca.pem")},
        sites=[dict(id="s1", label="서울"), dict(id="s2", label="부산")],
        members=members,
        devices=[
            dict(id="pc1", name="Office-One", site="s1", fingerprint=fingerprints["pc1"], generation=1),
            dict(id="pc2", name="Office-Two", site="s2", fingerprint=fingerprints["pc2"], generation=1),
        ],
    ))
    write_config("report", dict(
        endpoint=f"https://127.0.0.1:{report_port}/api/management/reports",
        ca=path("ca.pem"), cert=path("pc1.pem"), key=path("pc1.key"),
        id="pc1", generation=1, state=path("seq.json"),
    ))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--console-fixture", action="store_true",
        help="콘솔 인수 시험용 고정 로컬 픽스처(30443/30444/30449)를 생성합니다.",
    )
    parser.add_argument("directory", metavar="NEW_ABSOLUTE_DIRECTORY", type=Path)
    args = parser.parse_args()
    requested = args.directory
    if not requested.is_absolute() or requested.name == "..":
        parser.error("새 디렉터리의 절대 경로가 필요합니다.")
    if os.path.lexists(requested):
        parser.error("대상 경로가 이미 존재합니다.")

    try:
        parent = requested.parent.resolve(strict=True)
        if any(os.path.lexists(p / ".git") for p in (parent, *parent.parents)):
            parser.error("저장소 밖 경로를 사용하세요.")
        directory = parent / requested.name
        os.umask(0o077)
        directory.mkdir(mode=0o700)
    except FileExistsError:
        parser.error("대상 경로가 이미 존재합니다.")
    except (OSError, RuntimeError):
        parser.exit(1, "대상 디렉터리를 만들 수 없습니다. 상위 경로와 권한을 확인하세요.\n")

    try:
        os.chdir(directory)
        generate(directory, console_fixture=args.console_fixture)
    except (OSError, subprocess.CalledProcessError):
        parser.exit(1, "시험 파일 생성 실패. OpenSSL과 경로 권한을 확인하고 새 경로로 재시도하세요.\n")
    print("로컬 TLS/OIDC 시험 파일 생성 완료.")


if __name__ == "__main__":
    main()
