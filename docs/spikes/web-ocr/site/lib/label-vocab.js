// Search-oriented label vocabulary for zero-shot tagging of photos (prompt: "a photo of {label}").
// ~170 labels chosen for what people type into a photo search box. Extend freely: adding a label only
// costs one more row in the precomputed text-embedding table (512 floats).
export const LABELS = `a dog, a cat, a bird, a horse, a cow, a sheep, a tiger, a lion, an elephant, a giraffe, a zebra, a bear, a monkey, a fish, a butterfly, an insect, a rabbit, wildlife,
a person, a man, a woman, a child, a baby, a group of people, a portrait, a selfie, a crowd, a wedding, a party, a concert, a sports game, a football match, a basketball game, a tennis match, people running, a swimmer, a cyclist,
a beach, the ocean, a lake, a river, a waterfall, a mountain, a forest, a desert, a field, a garden, a park, snow, a sunset, the night sky, clouds, a rainbow, a city skyline, a street, a road, a bridge, a building, a house, a church, a castle, a monument, a statue, a skyscraper, an airport, a train station, a harbor,
a car, a truck, a bus, a bicycle, a motorcycle, a train, an airplane, a boat, a ship, a rocket, an astronaut, a helicopter,
food, a pizza, a burger, a salad, a cake, bread, fruit, vegetables, a cup of coffee, a drink, a restaurant, a kitchen, a bakery,
a living room, a bedroom, a bathroom, an office, a classroom, a store, a supermarket, a gym, a hospital, a museum, a library,
a document, a receipt, an invoice, a letter, a form, a handwritten note, a book, a book cover, a newspaper, a magazine, a scientific paper, a table of data, a spreadsheet, a chart, a diagram, a map, an infographic, a presentation slide, a whiteboard, a business card, a passport, an ID card, a ticket, a menu, a poster, a sign, a calendar,
a screenshot, a screenshot of a website, a screenshot of code, a screenshot of a chat conversation, a meme, a cartoon, a drawing, a painting, a logo, a QR code, a barcode,
a laptop, a phone, a keyboard, a television, a camera, a watch, a guitar, a piano, a toy, a ball, furniture, a chair, a bed, clothes, shoes, a hat, a bag, jewelry, flowers, a tree, a plant, fireworks, a christmas tree, a flag, money, tools, a medicine bottle`
  .split(',').map(s => s.trim()).filter(Boolean);
// what goes into the search index: the label without its article
export const plain = l => l.replace(/^(a|an|the) /, '');
