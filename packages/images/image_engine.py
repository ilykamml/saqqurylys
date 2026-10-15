#!/usr/bin/env python3
"""Bounded, single-request OpenCV worker. Images use framed binary stdin/stdout."""
import base64
import hashlib
import io
import json
import math
import os
import struct
import sys
import warnings

# Keep native libraries single-threaded before their imports, including outside Node.
for variable in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[variable] = "1"
try:
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024 * 1024, 1536 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (45, 46))
except (ImportError, ValueError, OSError):
    pass  # Dimension, byte and parent-process time limits also apply on non-POSIX hosts.

try:
    import cv2
    import numpy as np
    from PIL import Image, ImageOps, UnidentifiedImageError
except (ImportError, OSError):
    sys.stderr.write(json.dumps({"code": "IMAGE_DEPENDENCY_MISSING", "message": "Install packages/images/requirements.txt in .eve/images-venv or set IMAGE_PYTHON_EXECUTABLE to that environment's Python."}))
    sys.exit(3)

VERSION = "opencv-sift-pixels-v1"
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_PIXELS = 32_000_000
MAX_DIMENSION = 16_000
SAMPLE_SIDE = 1280
MAX_FEATURES = 700
MAX_HEADER_BYTES = 8 * 1024 * 1024
MAX_REVIEW_BYTES = 2 * 1024 * 1024
Image.MAX_IMAGE_PIXELS = MAX_PIXELS
cv2.setNumThreads(1)
cv2.setRNGSeed(0)


class ImageError(Exception):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def read_exact(size):
    data = sys.stdin.buffer.read(size)
    if len(data) != size:
        raise ImageError("IMAGE_PROTOCOL_ERROR", "Incomplete image request.")
    return data


def request():
    header_size = struct.unpack(">I", read_exact(4))[0]
    if not 0 < header_size <= MAX_HEADER_BYTES:
        raise ImageError("IMAGE_LIMIT_EXCEEDED", "Image request metadata exceeds 8 MiB.")
    header = json.loads(read_exact(header_size))
    lengths = header.get("lengths", [])
    if not isinstance(lengths, list) or len(lengths) > 2 or any(type(size) is not int or not 0 < size <= MAX_IMAGE_BYTES for size in lengths):
        raise ImageError("IMAGE_LIMIT_EXCEEDED", "Each image must contain 1 byte through 20 MiB; at most two images are accepted.")
    images = [read_exact(size) for size in lengths]
    if sys.stdin.buffer.read(1):
        raise ImageError("IMAGE_PROTOCOL_ERROR", "Unexpected trailing image request data.")
    return header, images


def respond(value, image=b""):
    metadata = json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack(">I", len(metadata)))
    sys.stdout.buffer.write(metadata)
    sys.stdout.buffer.write(image)
    sys.stdout.buffer.flush()


def decode(data):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as source:
                width, height = source.size
                if width * height > MAX_PIXELS or max(width, height) > MAX_DIMENSION:
                    raise ImageError("IMAGE_LIMIT_EXCEEDED", "Decoded image exceeds 32 megapixels or a 16000-pixel side.")
                if getattr(source, "is_animated", False):
                    raise ImageError("IMAGE_INVALID", "Animated images are not supported; select a still image explicitly.")
                source.load()  # Pillow does not accept truncated image streams by default.
                image = ImageOps.exif_transpose(source, in_place=False)
                original_width, original_height = image.size
                image.thumbnail((SAMPLE_SIDE, SAMPLE_SIDE), Image.Resampling.LANCZOS, reducing_gap=3.0)
                if image.mode in ("RGBA", "LA") or "transparency" in image.info:
                    rgba = image.convert("RGBA")
                    image = Image.new("RGB", rgba.size, 0xFFFFFF)
                    image.paste(rgba, mask=rgba.getchannel("A"))
                else:
                    image = image.convert("RGB")
                return np.asarray(image), original_width, original_height
    except ImageError:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise ImageError("IMAGE_LIMIT_EXCEEDED", "Decoded image exceeds the pixel limit.") from None
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError, EOFError, struct.error, OverflowError):
        raise ImageError("IMAGE_INVALID", "Image cannot be decoded as a complete, supported still image.") from None


def packed(array):
    return base64.b64encode(array.tobytes()).decode("ascii")


def extract_features(gray):
    # SIFT is OpenCV's established local-feature detector, not a semantic model.
    if min(gray.shape) < 16:
        return {"count": 0, "keypoints": "", "descriptors": ""}
    detector = cv2.SIFT_create(nfeatures=MAX_FEATURES, contrastThreshold=0.025, edgeThreshold=12)
    keypoints, descriptors = detector.detectAndCompute(gray, None)
    if descriptors is None:
        return {"count": 0, "keypoints": "", "descriptors": ""}
    keypoints = keypoints[:MAX_FEATURES]
    descriptors = descriptors[:len(keypoints)]
    points = np.asarray([point.pt for point in keypoints], dtype="<f4")
    return {"count": len(keypoints), "keypoints": packed(points), "descriptors": packed(np.clip(np.rint(descriptors), 0, 255).astype(np.uint8))}


def fingerprint(data):
    image, width, height = decode(data)
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    # Equalisation improves exposure/contrast resilience without encoding semantics.
    feature_gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
    preview = Image.fromarray(gray)
    preview.thumbnail((96, 96), Image.Resampling.LANCZOS)
    return {
        "version": VERSION, "sha256": hashlib.sha256(data).hexdigest(), "width": width, "height": height,
        "sampleWidth": image.shape[1], "sampleHeight": image.shape[0],
        "features": extract_features(feature_gray), "mirroredFeatures": extract_features(cv2.flip(feature_gray, 1)),
        "preview": {"width": preview.width, "height": preview.height, "gray": packed(np.asarray(preview))},
    }


def unpack_features(value):
    count = value["count"]
    if type(count) is not int or not 0 <= count <= MAX_FEATURES:
        raise ImageError("IMAGE_FINGERPRINT_INVALID", "Invalid stored local-feature count.")
    points = np.frombuffer(base64.b64decode(value["keypoints"], validate=True), dtype="<f4").reshape(count, 2)
    descriptors = np.frombuffer(base64.b64decode(value["descriptors"], validate=True), dtype=np.uint8).reshape(count, 128).astype(np.float32)
    if not np.isfinite(points).all():
        raise ImageError("IMAGE_FINGERPRINT_INVALID", "Stored keypoints are not finite.")
    return points, descriptors


def dimensions(value):
    return value["sampleWidth"], value["sampleHeight"]


def geometry(matrix, left_size, right_size):
    if matrix.shape != (3, 3) or not np.isfinite(matrix).all() or abs(matrix[2, 2]) < 1e-10:
        return None
    matrix = matrix / matrix[2, 2]
    width, height = left_size
    right_width, right_height = right_size
    corners = np.asarray([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]], dtype=np.float32)
    denominator = corners @ matrix[2, :2] + 1
    if denominator.min() <= 0 or denominator.max() / denominator.min() > 1.25:
        return None
    projected = cv2.perspectiveTransform(corners.reshape(1, 4, 2), matrix).reshape(4, 2)
    if not cv2.isContourConvex(projected):
        return None
    # A crop/resize/mirror is near-similarity geometry, not a new facade viewpoint.
    horizontal = (projected[1] - projected[0]) / max(width - 1, 1)
    vertical = (projected[3] - projected[0]) / max(height - 1, 1)
    scales = np.linalg.norm(horizontal), np.linalg.norm(vertical)
    if min(scales) < 0.03 or max(scales) > 32 or max(scales) / min(scales) > 1.2:
        return None
    if abs(float(horizontal @ vertical)) / (scales[0] * scales[1]) > 0.15:
        return None
    area = abs(cv2.contourArea(projected))
    rectangle = np.asarray([[0, 0], [right_width - 1, 0], [right_width - 1, right_height - 1], [0, right_height - 1]], dtype=np.float32)
    overlap, _ = cv2.intersectConvexConvex(projected, rectangle)
    right_area = max(1, (right_width - 1) * (right_height - 1))
    if area <= 1 or max(overlap / area, overlap / right_area) < 0.72 or min(overlap / area, overlap / right_area) < 0.08:
        return None
    return float(max(overlap / area, overlap / right_area))


def make_match(candidate, existing, identifier, orientation, matrix, score, method, inliers=0, ratio=0.0):
    return {
        "id": identifier, "score": float(min(1, max(0, score))), "method": method,
        "candidateSha256": candidate["sha256"], "existingSha256": existing["sha256"],
        "orientation": orientation, "homography": matrix.reshape(9).tolist(),
        "candidateSize": list(dimensions(candidate)), "existingSize": list(dimensions(existing)),
        "inlierCount": int(inliers), "inlierRatio": float(ratio),
    }


def correlate(left, right):
    left = left.astype(np.float32).reshape(-1)
    right = right.astype(np.float32).reshape(-1)
    left -= left.mean()
    right -= right.mean()
    denominator = float(np.linalg.norm(left) * np.linalg.norm(right))
    return float(left @ right / denominator) if denominator > 1e-6 else 0.0


def preview_match(candidate, existing, identifier, mirrored):
    left_preview, right_preview = candidate["preview"], existing["preview"]
    left_width, left_height = dimensions(candidate)
    right_width, right_height = dimensions(existing)
    if abs((left_width / left_height) / (right_width / right_height) - 1) > 0.015:
        return None
    left = np.frombuffer(base64.b64decode(left_preview["gray"], validate=True), dtype=np.uint8).reshape(left_preview["height"], left_preview["width"])
    right = np.frombuffer(base64.b64decode(right_preview["gray"], validate=True), dtype=np.uint8).reshape(right_preview["height"], right_preview["width"])
    if mirrored:
        left = cv2.flip(left, 1)
    left = cv2.resize(left, (right.shape[1], right.shape[0]), interpolation=cv2.INTER_AREA)
    correlation = correlate(left, right)
    if min(float(left.std()), float(right.std())) < 5 or correlation < 0.985:
        return None
    scale_x, scale_y = right_width / left_width, right_height / left_height
    matrix = np.asarray([[scale_x, 0, (scale_x - 1) / 2], [0, scale_y, (scale_y - 1) / 2], [0, 0, 1]], dtype=np.float64)
    return make_match(candidate, existing, identifier, "mirrored" if mirrored else "normal", matrix, correlation, "opencv-pixel-preview")


def geometric_match(candidate, existing, identifier, left_features, right_features, mirrored):
    left_points, left_descriptors = left_features
    right_points, right_descriptors = right_features
    if min(len(left_points), len(right_points)) < 12:
        return None
    matcher = cv2.BFMatcher(cv2.NORM_L2)
    forward = matcher.knnMatch(left_descriptors, right_descriptors, k=2)
    backward = matcher.knnMatch(right_descriptors, left_descriptors, k=2)
    reverse = {(first.trainIdx, first.queryIdx) for pair in backward if len(pair) == 2 for first, second in [pair] if first.distance < 0.76 * second.distance}
    good = [first for pair in forward if len(pair) == 2 for first, second in [pair] if first.distance < 0.76 * second.distance and (first.queryIdx, first.trainIdx) in reverse]
    if len(good) < 12:
        return None
    left = np.asarray([left_points[item.queryIdx] for item in good], dtype=np.float32)
    right = np.asarray([right_points[item.trainIdx] for item in good], dtype=np.float32)
    cv2.setRNGSeed(0)
    matrix, mask = cv2.findHomography(left, right, cv2.RANSAC, 2.5, maxIters=2500, confidence=0.995)
    if matrix is None or mask is None:
        return None
    inliers = mask.reshape(-1).astype(bool)
    count, ratio = int(inliers.sum()), float(inliers.mean())
    if count < 12 or ratio < 0.55 or geometry(matrix, dimensions(candidate), dimensions(existing)) is None:
        return None
    candidate_coverage = cv2.contourArea(cv2.convexHull(left[inliers])) / math.prod(dimensions(candidate))
    existing_coverage = cv2.contourArea(cv2.convexHull(right[inliers])) / math.prod(dimensions(existing))
    if max(candidate_coverage, existing_coverage) < 0.22 or min(candidate_coverage, existing_coverage) < 0.025:
        return None  # Do not promote a shared watermark, logo or repeated window to a photograph match.
    score = 0.7 * ratio + 0.3 * min(1, count / 60)
    return make_match(candidate, existing, identifier, "mirrored" if mirrored else "normal", matrix / matrix[2, 2], score, "opencv-sift-ransac", count, ratio)


def find_matches(header):
    candidate = header["candidate"]
    left = unpack_features(candidate["features"])
    mirrored_left = unpack_features(candidate["mirroredFeatures"])
    results = []
    entries = header["existing"]
    if len(entries) > 12:
        raise ImageError("IMAGE_LIMIT_EXCEEDED", "At most 12 fingerprints are accepted per image matching request.")
    for entry in entries:
        existing, identifier = entry["fingerprint"], entry["id"]
        right = unpack_features(existing["features"])
        matches = []
        for mirrored, features in ((False, left), (True, mirrored_left)):
            found = geometric_match(candidate, existing, identifier, features, right, mirrored)
            if found is None:
                found = preview_match(candidate, existing, identifier, mirrored)
            if found is not None:
                matches.append(found)
        if matches:
            results.append(max(matches, key=lambda match: match["score"]))
    return results


def verify(left_data, right_data, match):
    left_hash, right_hash = hashlib.sha256(left_data).hexdigest(), hashlib.sha256(right_data).hexdigest()
    if left_hash != match["candidateSha256"] or right_hash != match["existingSha256"]:
        raise ImageError("IMAGE_MATCH_MISMATCH", "VisualMatch is bound to different image bytes; candidate must be left and existing image right.")
    left, _, _ = decode(left_data)
    if left_hash == right_hash:
        return {"duplicate": True, "score": 1, "method": "sha256"}
    right, _, _ = decode(right_data)
    if match["method"] == "sha256":
        return {"duplicate": False, "score": 0, "method": "sha256"}
    if list(left.shape[1::-1]) != match["candidateSize"] or list(right.shape[1::-1]) != match["existingSize"]:
        raise ImageError("IMAGE_MATCH_MISMATCH", "VisualMatch dimensions do not describe these decoded images.")
    if match["orientation"] == "mirrored":
        left = cv2.flip(left, 1)
    matrix = np.asarray(match["homography"], dtype=np.float64).reshape(3, 3)
    method = "opencv-geometric-pixels"
    if geometry(matrix, tuple(match["candidateSize"]), tuple(match["existingSize"])) is None:
        return {"duplicate": False, "score": 0, "method": method}
    target_size = (right.shape[1], right.shape[0])
    warped = cv2.warpPerspective(left, matrix, target_size, flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    mask = cv2.warpPerspective(np.full(left.shape[:2], 255, dtype=np.uint8), matrix, target_size, flags=cv2.INTER_NEAREST)
    mask = cv2.erode(mask, np.ones((7, 7), dtype=np.uint8)) > 0
    if int(mask.sum()) < 1024:
        return {"duplicate": False, "score": 0, "method": method}
    # Only a global colour transform is allowed, not local edits or a new photograph.
    blurred_left = cv2.GaussianBlur(warped, (5, 5), 0.8).astype(np.float32) / 255
    blurred_right = cv2.GaussianBlur(right, (5, 5), 0.8).astype(np.float32) / 255
    pixels_left, pixels_right = blurred_left[mask], blurred_right[mask]
    step = max(1, len(pixels_left) // 20_000)
    fit_left = np.column_stack((pixels_left[::step], np.ones(len(pixels_left[::step]), dtype=np.float32)))
    coefficients, _, _, _ = np.linalg.lstsq(fit_left, pixels_right[::step], rcond=None)
    corrected = np.clip(pixels_left @ coefficients[:3] + coefficients[3], 0, 1)
    residual = np.abs(corrected - pixels_right)
    mean_error, tail_error = float(residual.mean()), float(np.quantile(residual, 0.95))
    gray_left = cv2.cvtColor(blurred_left, cv2.COLOR_RGB2GRAY)
    gray_right = cv2.cvtColor(blurred_right, cv2.COLOR_RGB2GRAY)
    correlation = correlate(gray_left[mask], gray_right[mask])
    detail_left = gray_left - cv2.GaussianBlur(gray_left, (0, 0), 2)
    detail_right = gray_right - cv2.GaussianBlur(gray_right, (0, 0), 2)
    detail_correlation = correlate(detail_left[mask], detail_right[mask])
    # Spatial agreement prevents a shared facade patch hiding new sky/people/construction.
    ys, xs = np.nonzero(mask)
    tiles = []
    for y0, y1 in zip(np.linspace(int(ys.min()), int(ys.max()) + 1, 9, dtype=int)[:-1], np.linspace(int(ys.min()), int(ys.max()) + 1, 9, dtype=int)[1:]):
        for x0, x1 in zip(np.linspace(int(xs.min()), int(xs.max()) + 1, 9, dtype=int)[:-1], np.linspace(int(xs.min()), int(xs.max()) + 1, 9, dtype=int)[1:]):
            region = mask[y0:y1, x0:x1]
            if region.size < 64 or region.mean() < 0.8:
                continue
            a, b = gray_left[y0:y1, x0:x1][region], gray_right[y0:y1, x0:x1][region]
            if min(float(a.std()), float(b.std())) >= 0.018:
                tiles.append(correlate(a, b))
    fraction = sum(value >= 0.94 for value in tiles) / max(1, len(tiles))
    median = float(np.median(tiles)) if tiles else 0
    duplicate = bool(correlation >= 0.965 and detail_correlation >= 0.82 and mean_error <= 0.045 and tail_error <= 0.13 and len(tiles) >= 4 and fraction >= 0.85)
    score = float(max(0, min(1, correlation, 1 - 2 * mean_error, median)))
    return {"duplicate": duplicate, "score": score, "method": method}


def prepare(data):
    image, _, _ = decode(data)
    image = Image.fromarray(image)
    while True:
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=86, subsampling=2, optimize=False, progressive=False, exif=b"")
        encoded = output.getvalue()
        if len(encoded) <= MAX_REVIEW_BYTES:
            return {"mediaType": "image/jpeg", "width": image.width, "height": image.height}, encoded
        image = image.resize((max(1, image.width * 3 // 4), max(1, image.height * 3 // 4)), Image.Resampling.LANCZOS)


def main():
    header, images = request()
    operation = header.get("operation")
    if operation == "fingerprint" and len(images) == 1:
        respond(fingerprint(images[0]))
    elif operation == "match" and not images:
        respond(find_matches(header))
    elif operation == "verify" and len(images) == 2:
        respond(verify(images[0], images[1], header["match"]))
    elif operation == "prepare" and len(images) == 1:
        metadata, encoded = prepare(images[0])
        respond(metadata, encoded)
    else:
        raise ImageError("IMAGE_PROTOCOL_ERROR", "Unknown image operation or incorrect number of images.")


if __name__ == "__main__":
    try:
        main()
    except ImageError as error:
        sys.stderr.write(json.dumps({"code": error.code, "message": str(error)}))
        sys.exit(2)
    except MemoryError:
        sys.stderr.write(json.dumps({"code": "IMAGE_LIMIT_EXCEEDED", "message": "Image operation exceeded its bounded process memory."}))
        sys.exit(2)
    except (KeyError, TypeError, ValueError, struct.error) as error:
        sys.stderr.write(json.dumps({"code": "IMAGE_FINGERPRINT_INVALID", "message": "Invalid image fingerprint or request metadata: " + str(error)[:200]}))
        sys.exit(2)
    except Exception as error:
        sys.stderr.write(json.dumps({"code": "IMAGE_PROCESS_FAILED", "message": type(error).__name__ + ": " + str(error)[:300]}))
        sys.exit(2)
