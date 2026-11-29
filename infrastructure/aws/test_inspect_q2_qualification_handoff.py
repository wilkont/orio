from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
import zipfile


spec = spec_from_file_location("inspect_q2", Path(__file__).with_name("inspect-q2-qualification-handoff.py"))
q2 = module_from_spec(spec)
spec.loader.exec_module(q2)


class InventoryTest(unittest.TestCase):
    def test_rejects_escaped_encrypted_or_duplicate_archive_names(self):
        for names in (("../outside",), ("C:/bad",), ("A/file", "a/File"), ("a//file",)):
            with self.subTest(names=names), BytesIO() as data:
                with zipfile.ZipFile(data, "w") as archive:
                    for name in names:
                        archive.writestr(name, "fixture")
                with self.assertRaisesRegex(ValueError, "Unsafe"):
                    q2.inspect_archive(data.getvalue(), 20, 200)

    def test_rejects_mutated_pin_before_parsing_and_rejects_production_handoff(self):
        import hashlib
        with tempfile.TemporaryDirectory() as base:
            path = Path(base) / "handoff.json"
            block = {"account": q2.TARGET[0], "region": q2.TARGET[1], "runId": q2.TARGET[2],
                     "chainId": "8453", "function": q2.TARGET[4], "status": "READY_FOR_SEPARATE_APPROVAL_NOT_DEPLOYED",
                     "startConcurrency": 0, "signingEnabled": False, "deployed": False, "approvedWindow": None}
            path.write_bytes(json.dumps(block).encode())
            with self.assertRaisesRegex(ValueError, "pinned bytes"):
                q2.inspect_handoff(path, "f" * 64)
            with self.assertRaisesRegex(ValueError, "paused q2 testnet"):
                q2.inspect_handoff(path, hashlib.sha256(path.read_bytes()).hexdigest())

    def test_archives_are_read_without_extracting(self):
        with BytesIO() as data:
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr("folder/", "")
                archive.writestr("folder/item", "ok")
            self.assertEqual(q2.inspect_archive(data.getvalue(), 2, 2), {"folder/item": b"ok"})
            with self.assertRaisesRegex(ValueError, "inspection bounds"):
                q2.inspect_archive(data.getvalue(), 2, 1)


if __name__ == "__main__":
    unittest.main()
