"""Build offline assets from GeoNames cities5000.zip and Natural Earth Admin 0 GeoJSON."""

import argparse
import gzip
import json
from pathlib import Path
from zipfile import ZipFile


def read_cities(source):
    # GeoNames PPLX records are sections of a larger populated place.
    with ZipFile(source) as archive:
        for line in archive.read("cities5000.txt").decode("utf-8").splitlines():
            fields = line.split("\t")
            if fields[7] == "PPLX":
                continue
            yield [
                int(fields[0]),
                fields[1],
                float(fields[5]),
                float(fields[4]),
                fields[8],
                fields[10],
                int(fields[14]),
            ]


def read_polygons(source):
    for feature in json.loads(source.read_text(encoding="utf-8"))["features"]:
        code = feature["properties"]["ISO_A2_EH"]
        if code == "-99":
            continue
        geometry = feature["geometry"]
        coordinates = geometry["coordinates"]
        polygons = coordinates if geometry["type"] == "MultiPolygon" else [coordinates]
        for polygon in polygons:
            rings = [[[round(x, 5), round(y, 5)] for x, y in ring] for ring in polygon]
            longitudes, latitudes = zip(*rings[0])
            yield [
                code,
                [min(longitudes), min(latitudes), max(longitudes), max(latitudes)],
                rings,
            ]


def read_admin1(source):
    for line in source.read_text(encoding="utf-8").splitlines():
        code, name, *_ = line.split("\t")
        yield code, name


def write_snapshot(output, name, data):
    payload = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    (output / f"{name}.json.gz").write_bytes(gzip.compress(payload.encode(), mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cities_zip", type=Path)
    parser.add_argument("countries_geojson", type=Path)
    parser.add_argument("admin1_codes", type=Path, nargs="?")
    args = parser.parse_args()
    output = Path(__file__).resolve().parents[1] / "src/community/location-data"
    output.mkdir(parents=True, exist_ok=True)
    for name, rows in (
        ("cities", read_cities(args.cities_zip)),
        ("countries", read_polygons(args.countries_geojson)),
    ):
        write_snapshot(output, name, list(rows))
    if args.admin1_codes:
        write_snapshot(output, "admin1", dict(read_admin1(args.admin1_codes)))


if __name__ == "__main__":
    main()
