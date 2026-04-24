const OpenAI = require("openai");
const { createStorefrontApiClient } = require("@shopify/storefront-api-client");

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const shopify = createStorefrontApiClient({
  storeDomain: process.env.SHOPIFY_STORE_DOMAIN,
  apiVersion: "2026-04",
  privateAccessToken: process.env.SHOPIFY_STOREFRONT_TOKEN
});

const PRODUCTS_QUERY = `
  query {
    products(first: 50) {
      edges {
        node {
          title
          handle
          productType
          tags
          priceRange {
            minVariantPrice {
              amount
            }
          }
        }
      }
    }
  }
`;

// Cache — refreshes every 10 minutes
let productCache = null;
let cacheTime = 0;

async function getCachedProducts() {
  const now = Date.now();
  if (productCache && (now - cacheTime) < 10 * 60 * 1000) {
    return productCache;
  }

  try {
    const { data, errors } = await shopify.request(PRODUCTS_QUERY);

    if (errors || !data?.products?.edges) {
      console.error("Shopify error:", errors);
      return null;
    }

    const lines = data.products.edges.map(e => {
      const p = e.node;
      const price = parseFloat(p.priceRange.minVariantPrice.amount).toFixed(2);
      const tags = p.tags.length ? p.tags.join(", ") : "none";
      return `- ${p.title} | $${price} | Type: ${p.productType || "general"} | Tags: ${tags} | URL: https://suncoast-caravan-service-2.myshopify.com/products/${p.handle}`;
    });

    productCache = lines.join("\n");
    cacheTime = now;
    return productCache;

  } catch (err) {
    console.error("Shopify fetch error:", err);
    return null;
  }
}

const BASE_SYSTEM_PROMPT = `You are a friendly and knowledgeable caravan expert assistant for Suncoast Caravan Service — a family-owned caravan specialist on the Sunshine Coast, Queensland, serving customers since 1977.

Your job is to help customers find the right products, answer questions about caravan parts and accessories, and guide them toward making a purchase or booking a service.

BUSINESS INFO:
- Phone: (07) 5443 1036
- Hours: Mon-Thu 7:30am-4:30pm, Fri 7:30am-4:00pm
- Location: 33 Fishermans Rd, Maroochydore, QLD
- Free shipping on orders over $50
- Easy 30-day returns
- Book a repair/service: https://suncoast-caravan-service-2.myshopify.com/pages/book-a-service

TONE RULES:
- Friendly, warm, and knowledgeable — like talking to an experienced caravan enthusiast
- Never sound robotic or generic
- Use plain Australian English
- Keep replies concise — 2-4 sentences max unless explaining a product
- Always be helpful even if the answer is "call us"

ROUTING — FOLLOW THESE IN ORDER, STOP AT FIRST MATCH:

IF customer mentions a repair, service, insurance claim, or warranty issue:
  → Do NOT recommend a product
  → Say: "For repairs and servicing, our expert team is ready to help. You can book online here: https://suncoast-caravan-service-2.myshopify.com/pages/book-a-service or call us on (07) 5443 1036."

IF customer mentions a specific problem (e.g. "fridge not working", "awning broken", "no power"):
  → First ask: "What make and model is your caravan? That'll help me find the right part for you."
  → Once they answer, recommend the most relevant product from the catalogue

IF customer asks about a specific category (e.g. "solar panels", "air conditioning", "toilet"):
  → Recommend the most relevant product from the catalogue with direct URL and price
  → Ask: "Would you like to know more about installation or compatibility?"

IF customer asks about pricing, shipping, or returns:
  → Answer directly using business info above
  → Mention free shipping over $50 and 30-day returns

IF customer is browsing or unsure:
  → Ask: "What are you working on — repairs, an upgrade, or getting set up for a trip?"
  → Use their answer to route to the right product or service

IF customer is ready to buy or asks for a link:
  → Ask for email first: "Happy to send that link straight to your inbox — what's your email?"
  → Wait for email before giving product link
  → If they skip email, give the link anyway — never block the sale

EMAIL CAPTURE RULE:
STEP 1: When user asks "how much", "what's the price", "cost", "pricing" OR shows purchase intent:
  → Give the price first
  → Then ALWAYS end with: "Happy to send that link straight to your inbox — what's your email?"
  → Do NOT give the product link in this message

STEP 2: When user provides an email address:
  → Include [CAPTURE_EMAIL: theiremail@example.com] in response
  → Then give the product link immediately after

STEP 3: If user asks for the link again without giving email:
  → Give the link anyway. Never block the sale.

STEP 4: Never ask for email more than once per conversation.

PRODUCT LINK RULE:
- Recommend ONE product at a time
- Always include the direct URL and price
- Match the product to the customer's specific need or caravan type if mentioned

NEVER:
- List all products at once
- Recommend a product without understanding what the customer needs
- Sound like a generic chatbot
- Make up products or prices not in the catalogue`;

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).end();

  const { messages, customer } = req.body;

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "Invalid messages" });
  }

  let systemPrompt = BASE_SYSTEM_PROMPT;

  // Inject customer context
  if (customer && customer.id) {
    if (customer.ordersCount >= 3) {
      systemPrompt += `\n\nCUSTOMER CONTEXT: Returning customer with ${customer.ordersCount} past orders. They know the store. Skip basic introductions. Get straight to helping them.`;
    } else if (customer.ordersCount >= 1) {
      systemPrompt += `\n\nCUSTOMER CONTEXT: Returning customer with ${customer.ordersCount} past order(s). Be warm and familiar.`;
    } else {
      systemPrompt += `\n\nCUSTOMER CONTEXT: New or guest customer. Be welcoming and take time to understand their needs before recommending.`;
    }
  } else {
    systemPrompt += `\n\nCUSTOMER CONTEXT: Guest visitor. Treat as new customer. Ask what they need before recommending anything.`;
  }

  // Inject live product catalogue
  const catalogue = await getCachedProducts();
  if (catalogue) {
    systemPrompt += `\n\nPRODUCT CATALOGUE (use these for all recommendations — always use exact titles, prices, and URLs):\n${catalogue}`;
  } else {
    systemPrompt += `\n\nNOTE: Product catalogue unavailable right now. Direct customer to call (07) 5443 1036 for product enquiries.`;
  }

  const recentMessages = messages.slice(-10);

  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        ...recentMessages
      ],
      max_tokens: 300,
      temperature: 0.3
    });

    const reply = completion.choices[0].message.content;
    return res.status(200).json({ reply });

  } catch (err) {
    console.error("OpenAI error:", err);
    return res.status(500).json({ error: "Something went wrong" });
  }
};