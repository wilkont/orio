import importlib.util
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile


spec = importlib.util.spec_from_file_location("q2retry", Path(__file__).with_name("build-q2-retry-bundle.py"))
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)


class RetryArchiveSafetyTest(unittest.TestCase):
    def test_rejects_traversal_ambiguous_names_and_case_collisions(self):
        for names in (("../outside",), ("/absolute",), ("a//b",), ("a\\b",), ("A/file", "a/file")):
            with self.subTest(names=names), self.assertRaises(ValueError):
                bundle.check_entries([zipfile.ZipInfo(name) for name in names])

    def test_rejects_symlinks_and_encrypted_entries(self):
        link = zipfile.ZipInfo("link")
        link.external_attr = (stat.S_IFLNK | 0o700) << 16
        encrypted = zipfile.ZipInfo("encrypted")
        encrypted.flag_bits = 1
        for info in (link, encrypted):
            with self.assertRaisesRegex(ValueError, "Unsafe"):
                bundle.check_entries([info])

    def test_changed_base_never_writes_bundle(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            base, output = root / "wrong.zip", root / "output.zip"
            with zipfile.ZipFile(base, "x") as archive:
                archive.writestr("innocent", "wrong archive")
            with self.assertRaisesRegex(ValueError, "exact previously verified"):
                bundle.build(base, output)
            self.assertFalse(output.exists())
