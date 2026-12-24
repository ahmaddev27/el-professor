import os
import sys
from pathlib import Path

# The image carries no lxml, so openpyxl writes with the standard library there.
# Set before openpyxl is imported, so a developer's lxml does not change the XML
# the byte pins compare.
os.environ["OPENPYXL_LXML"] = "False"

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
