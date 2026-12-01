import { json } from '@sveltejs/kit';
import {
	bodyErrorResponse,
	readJsonBody,
	readFormDataBody,
	RequestBodyError
} from '$lib/server/requestBody';
import { uploadToR2, deleteFromR2 } from '$lib/server/s3Client';
import { requireAuthSession, requireAnyRole, requireSessionBranch } from '$lib/server/apiAuth';
import {
	isAllowedProductImageMime,
	hasProductImageSignature,
	PRODUCT_IMAGE_MAX_BYTES,
	PRODUCT_IMAGE_REQUEST_MAX_BYTES,
	isPublicProductImageKey,
	productImageExtension,
	extractBranchFromProductImageKey
} from '$lib/server/r2ObjectPolicy';

export async function GET({ url, platform }) {
	const key = url.searchParams.get('key');
	const bucket = platform?.env?.STORAGE;
	if (!isPublicProductImageKey(key) || !bucket) {
		return json(
			{ success: false, code: 'NOT_FOUND', message: 'Gambar tidak ditemukan' },
			{ status: 404 }
		);
	}

	if (
		platform?.env?.BRANCH_ACCOUNT_MODE === 'backend' &&
		extractBranchFromProductImageKey(key) !== platform.env.BRANCH_ACCOUNT_IDENTITY
	)
		return json({ error: 'Not found' }, { status: 404 });
	const object = await bucket.get(key);
	if (!object) {
		return json(
			{ success: false, code: 'NOT_FOUND', message: 'Gambar tidak ditemukan' },
			{ status: 404 }
		);
	}

	return new Response(object.body as unknown as ReadableStream, {
		headers: {
			'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream',
			'Cache-Control': 'public, max-age=31536000, immutable'
		}
	});
}

export async function POST({ request, platform, locals }) {
	// Auth sebelum try: kitError tidak boleh ketelan catch jadi 500
	const branch = requireSessionBranch(locals);
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik', 'admin']);

	try {
		const formData = await readFormDataBody(request, PRODUCT_IMAGE_REQUEST_MAX_BYTES);
		const file = formData.get('file');

		if (!(file instanceof File)) {
			return json(
				{ success: false, code: 'VALIDATION_ERROR', message: 'File gambar wajib disertakan' },
				{ status: 400 }
			);
		}

		if (!isAllowedProductImageMime(file.type)) {
			return json(
				{
					success: false,
					code: 'VALIDATION_ERROR',
					message: 'Tipe file tidak valid. Hanya diperbolehkan: jpg, png, webp'
				},
				{ status: 400 }
			);
		}

		if (file.size > PRODUCT_IMAGE_MAX_BYTES) {
			return json(
				{
					success: false,
					code: 'PAYLOAD_TOO_LARGE',
					message: 'Ukuran file terlalu besar. Maksimal 5MB.'
				},
				{ status: 400 }
			);
		}

		const bucket = platform?.env?.STORAGE;
		if (!bucket) {
			return json(
				{
					success: false,
					code: 'SERVICE_UNAVAILABLE',
					message: 'Layanan penyimpanan tidak tersedia'
				},
				{ status: 503 }
			);
		}

		const buffer = await file.arrayBuffer();
		if (!hasProductImageSignature(buffer, file.type)) {
			return json(
				{
					success: false,
					code: 'VALIDATION_ERROR',
					message: 'Isi file tidak valid (signature gambar tidak cocok)'
				},
				{ status: 400 }
			);
		}

		const ext = productImageExtension(file.type);
		const key = `produk/${branch}/${crypto.randomUUID()}.${ext}`;

		const publicUrl = await uploadToR2(key, buffer, file.type, bucket, {
			branch,
			uploaded_by: session.username,
			version: '1'
		});

		return json({ url: publicUrl, key });
	} catch (err) {
		if (err instanceof RequestBodyError) return bodyErrorResponse(err);
		console.error('[upload] Error:', err);
		return json(
			{ success: false, code: 'SERVER_ERROR', message: 'Gagal mengunggah gambar' },
			{ status: 500 }
		);
	}
}

export async function DELETE({ request, platform, locals }) {
	// Auth sebelum try: kitError tidak boleh ketelan catch jadi 500
	const branch = requireSessionBranch(locals);
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik', 'admin']);

	try {
		const { key } = ((await readJsonBody(request)) ?? {}) as { key?: unknown };

		if (!isPublicProductImageKey(key)) {
			return json(
				{ success: false, code: 'VALIDATION_ERROR', message: 'Key gambar produk tidak valid' },
				{ status: 400 }
			);
		}

		// Isolasi cabang: Pemilik cabang A tidak boleh menghapus gambar milik cabang B atau legacy key
		const keyBranch = extractBranchFromProductImageKey(key);
		if (session.role !== 'admin' && (!keyBranch || keyBranch !== branch)) {
			return json(
				{
					success: false,
					code: 'BRANCH_FORBIDDEN',
					message: 'Akses ditolak: tidak dapat menghapus gambar milik cabang lain'
				},
				{ status: 403 }
			);
		}

		const bucket = platform?.env?.STORAGE;
		if (!bucket) {
			return json(
				{
					success: false,
					code: 'SERVICE_UNAVAILABLE',
					message: 'Layanan penyimpanan tidak tersedia'
				},
				{ status: 503 }
			);
		}

		await deleteFromR2(key, bucket);
		return json({ success: true });
	} catch (err) {
		if (err instanceof RequestBodyError) return bodyErrorResponse(err);
		console.error('[upload] Delete error:', err);
		return json(
			{ success: false, code: 'SERVER_ERROR', message: 'Gagal menghapus gambar' },
			{ status: 500 }
		);
	}
}
