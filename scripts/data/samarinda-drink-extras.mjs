const drinkExtrasList = [
	'47e6b1ed-9d48-4d7b-a5a7-ecfbb491f213', // Topping Keju
	'b0c6ddf3-860f-4c96-bede-bef1dae4b98f', // Topping Milo
	'229cf3f2-8e0b-45ed-806c-d2635e0ffd62', // Topping Oreo
	'e1692dca-8581-4c89-87cd-1718e3ad9e7d', // Topping Cococrunch
	'3b71b097-682b-41d8-a24e-85efe5e5a90a', // Durian
	'22105d6e-de2c-48eb-aa90-c15dc5ee3756', // Madu
	'0ffe4a9f-65dd-4c67-ae6c-257bbf874103', // Yoghurt
	'42d522cc-d9bb-4d08-baa2-de5818349595', // Yakult
	'679787da-3b1d-4a00-bcd7-0e8040c829de', // Susu UHT Kecil
	'7bfc6368-5e9d-4cc6-b52c-c6dcdad2f9ff', // Susu UHT Jumbo
	'e2d886eb-201e-4339-8c83-3d2260598b75', // Tropicana kecil
	'f4274f04-f2f9-485b-8d26-e17185424acf' // Tropicana Jumbo
];

export const standardJusExtras = JSON.stringify(drinkExtrasList);
export const kocokExtras = JSON.stringify(drinkExtrasList);
export const nonjusExtras = JSON.stringify(drinkExtrasList);
export const noExtras = JSON.stringify([]);
