"""Optional Instaloader reauthentication after a verified login_required response only."""
import configparser
import fcntl
import http.cookiejar
import json
import os
import stat


class OwnerAuthenticationRequired(Exception):
    pass


def reauthenticate(credential_file, cookie_file):
    """Uses the caller's already installed Instagram-only bounded network guard."""
    if not credential_file or not os.path.isabs(credential_file):
        raise OwnerAuthenticationRequired("Explicit credential file required")
    fd = os.open(credential_file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 65536:
            raise OwnerAuthenticationRequired("Credential file must be private, owned, regular and <=64KiB")
        with os.fdopen(fd, encoding="utf-8", closefd=False) as stream:
            content = stream.read()
        if content.lstrip().startswith("{"):
            credentials = json.loads(content)
        else:
            parser = configparser.ConfigParser(interpolation=None)
            parser.read_string("[credentials]\n" + content)
            values = dict(parser["credentials"])
            if set(values) != {"mail", "pass"}:
                raise OwnerAuthenticationRequired("Credential file must contain mail and pass")
            credentials = {"username": values["mail"], "password": values["pass"]}
        del content
    finally:
        os.close(fd)
    if (not isinstance(credentials, dict) or set(credentials) != {"username", "password"}
            or not all(isinstance(credentials[k], str) and credentials[k] for k in ("username", "password"))):
        raise OwnerAuthenticationRequired("Credential file must contain username and password")
    lock = os.open(cookie_file + ".login.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise OwnerAuthenticationRequired("Another session renewal is in progress") from None
        try:
            import instaloader
        except ImportError:
            raise OwnerAuthenticationRequired("Install instaloader==4.15.4 in the configured Instagram Python runtime") from None
        loader = instaloader.Instaloader(quiet=True, sleep=False, max_connection_attempts=1, request_timeout=10)
        try:
            loader.login(credentials["username"], credentials["password"])
            verified = loader.test_login()
            # Instagram accepts an email at login but returns the account's username.
            if (not verified or ("@" not in credentials["username"]
                    and verified.casefold() != credentials["username"].casefold())
                    or str(loader.context.user_id) != loader.context.save_session().get("ds_user_id")):
                raise OwnerAuthenticationRequired("Login identity was not verified")
        except (instaloader.TwoFactorAuthRequiredException, instaloader.BadCredentialsException, instaloader.LoginException) as exc:
            raise OwnerAuthenticationRequired(type(exc).__name__) from None
        finally:
            credentials.clear()
        session = loader.context.save_session()
        if not session.get("sessionid"):
            raise OwnerAuthenticationRequired("Library login did not return an authenticated session")
        jar = http.cookiejar.CookieJar()
        for name, value in session.items():
            if not isinstance(name, str) or not isinstance(value, str):
                raise OwnerAuthenticationRequired("Unexpected ready-library session format")
            jar.set_cookie(http.cookiejar.Cookie(0, name, value, None, False, ".instagram.com", True, True,
                                                "/", True, True, None, True, None, None, {}))
        return jar, lock
    except BaseException:
        os.close(lock)
        raise
