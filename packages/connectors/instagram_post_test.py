"""Offline checks for the real yt-dlp native transport admission boundary."""
import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import socket
import tempfile

import unittest
import urllib.request

import yt_dlp
from yt_dlp.networking import _urllib

spec = importlib.util.spec_from_file_location("instagram_post", Path(__file__).with_name("instagram_post.py"))
assert spec and spec.loader
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
gallery_spec = importlib.util.spec_from_file_location("instagram_gallery", Path(__file__).with_name("instagram_gallery.py"))
assert gallery_spec and gallery_spec.loader
gallery_module = importlib.util.module_from_spec(gallery_spec)
gallery_spec.loader.exec_module(gallery_module)


class ProfileGraphqlCompatibilityTests(unittest.TestCase):
    def test_only_profile_content_query_gets_missing_flag_on_a_copy(self):
        calls = []
        api = SimpleNamespace(_call_graphql=lambda opname, variables, **kwargs: (
            calls.append((opname, variables, kwargs)) or "native result"))
        gallery_module.install_profile_query_compatibility(SimpleNamespace(api=api))
        original = {"after": "cursor"}

        result = api._call_graphql("PolarisProfilePageContentQuery", original, header="value")

        self.assertEqual(result, "native result")
        self.assertEqual(original, {"after": "cursor"})
        self.assertEqual(calls[0][1], {
            "after": "cursor",
            "__relay_internal__pv__PolarisProfileInformTreatmentBannerEnabledrelayprovider": False,
        })
        self.assertIsNot(calls[0][1], original)
        self.assertEqual(calls[0][2], {"header": "value"})

    def test_other_operations_and_caller_supplied_profile_flag_are_unchanged(self):
        calls = []
        api = SimpleNamespace(_call_graphql=lambda opname, variables, **kwargs: (
            calls.append((opname, variables, kwargs)) or variables))
        gallery_module.install_profile_query_compatibility(SimpleNamespace(api=api))
        variables = {"id": "profile"}

        self.assertIs(api._call_graphql("OtherOperation", variables), variables)
        self.assertIs(calls[0][1], variables)

        supplied = {"flag": True}
        supplied[gallery_module.PROFILE_TREATMENT_VARIABLE] = True
        result = api._call_graphql(gallery_module.PROFILE_CONTENT_QUERY, supplied)
        self.assertEqual(result[gallery_module.PROFILE_TREATMENT_VARIABLE], True)
        self.assertIsNot(result, supplied)



class TransportAdmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.native_dns = staticmethod(socket.getaddrinfo)
        cls.native_handler = _urllib.HTTPHandler
        cls.pins = {host: "1.1.1.1" for host in ("instagram.com", "www.instagram.com", "i.instagram.com")}
        cls.downloader = module.protected_downloader(yt_dlp, cls.pins)

    @classmethod
    def tearDownClass(cls):
        socket.getaddrinfo = cls.native_dns
        _urllib.HTTPHandler = cls.native_handler

    def test_dns_is_pinned_without_resolving_source_hostname(self):
        addresses = socket.getaddrinfo("www.instagram.com", 443, type=socket.SOCK_STREAM)
        self.assertTrue(addresses)
        self.assertTrue(all(address[4][0] == "1.1.1.1" for address in addresses))
        for host, port in (("127.0.0.1", 443), ("unknown.example", 443), ("www.instagram.com", 80)):
            with self.assertRaises(ValueError):
                socket.getaddrinfo(host, port)

    def test_private_pins_are_rejected(self):
        for address in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "::1"):
            with self.assertRaises(ValueError):
                module.protected_downloader(yt_dlp, {**self.pins, "www.instagram.com": address})

    def test_request_and_redirect_destinations_reject_non_https_other_hosts_and_ports(self):
        handler = _urllib.HTTPHandler()
        opener = urllib.request.OpenerDirector()
        opener.add_handler(handler)
        for url in ("http://www.instagram.com/reel/abcdef/", "https://127.0.0.1/",
                    "https://cdn.example.org/", "https://www.instagram.com:444/",
                    "https://user@www.instagram.com/"):
            with self.assertRaises(ValueError):
                handler.http_request(urllib.request.Request(url))
        request = handler.http_request(urllib.request.Request("https://www.instagram.com/p/abcdef/"))
        self.assertEqual(request.get_header("Accept-encoding"), "identity")

    def test_only_native_https_handler_is_installed(self):
        with self.downloader({"quiet": True, "proxy": ""}) as downloader:
            handlers = list(downloader._request_director.handlers.values())
            self.assertEqual(len(handlers), 1)
            self.assertIsInstance(handlers[0], _urllib.UrllibRH)
            self.assertEqual(handlers[0]._SUPPORTED_URL_SCHEMES, ("https",))
            self.assertEqual(handlers[0]._SUPPORTED_PROXY_SCHEMES, ())

    def test_audio_cdn_admission_is_exact_to_instagram_edge_family(self):
        module.protected_downloader(yt_dlp, self.pins, allow_audio=True)
        handler = _urllib.HTTPHandler()
        opener = urllib.request.OpenerDirector()
        opener.add_handler(handler)
        request = handler.http_request(urllib.request.Request("https://instagram.fala5-2.fna.fbcdn.net/audio.m4a"))
        self.assertEqual(request.get_header("Accept-encoding"), "identity")
        for url in ("https://scontent.example.fbcdn.net/audio.m4a", "https://instagram.example.fbcdn.net/audio.m4a",
                    "https://instagram.fala5-2.fna.fbcdn.net:444/audio.m4a"):
            with self.assertRaises(ValueError):
                handler.http_request(urllib.request.Request(url))
    def test_proxy_configuration_is_rejected(self):
        previous = os.environ.get("HTTPS_PROXY")
        try:
            os.environ["HTTPS_PROXY"] = "http://127.0.0.1:8080"
            with self.assertRaises(ValueError):
                module.protected_downloader(yt_dlp, self.pins)
        finally:
            if previous is None:
                os.environ.pop("HTTPS_PROXY", None)
            else:
                os.environ["HTTPS_PROXY"] = previous

class InstagramCookieAdmissionTests(unittest.TestCase):
    def test_cookie_file_must_be_private_owned_and_instagram_only(self):
        with tempfile.TemporaryDirectory() as directory:
            cookie_path = Path(directory) / "cookies.txt"
            cookie_path.write_text("# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t2147483647\tsessionid\ttoken\n", encoding="utf-8")
            cookie_path.chmod(0o600)
            self.assertTrue(module.valid_instagram_cookie_file(str(cookie_path)))
            cookie_path.write_text("# Netscape HTTP Cookie File\n.evil.example\tTRUE\t/\tTRUE\t2147483647\tsessionid\ttoken\n", encoding="utf-8")
            self.assertFalse(module.valid_instagram_cookie_file(str(cookie_path)))
            cookie_path.write_text("# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t2147483647\tsessionid\ttoken\n", encoding="utf-8")
            cookie_path.chmod(0o644)
            self.assertFalse(module.valid_instagram_cookie_file(str(cookie_path)))



if __name__ == "__main__":
    unittest.main()
