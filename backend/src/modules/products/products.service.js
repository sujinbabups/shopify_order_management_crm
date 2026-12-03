const { Injectable, Dependencies, BadRequestException, Logger } = require('@nestjs/common');
const { Op } = require('sequelize');
const { ShopifyApiService } = require('../shopify/shopify-api.service');

@Injectable()
@Dependencies('SEQUELIZE', 'PRODUCT_REPOSITORY', 'SHOPIFY_STORE_REPOSITORY', ShopifyApiService)
class ProductsService {
  constructor(sequelize, productRepository, shopifyStoreRepository, shopifyApiService) {
    this.sequelize = sequelize;
    this.productRepository = productRepository;
    this.shopifyStoreRepository = shopifyStoreRepository;
    this.shopifyApiService = shopifyApiService;
    this.logger = new Logger('ProductsService');
  }

  async findAll({ search = '', page = 1, limit = 50 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const where = {};
    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      where[Op.or] = [
        { title: { [Op.iLike]: term } },
        { sku: { [Op.iLike]: term } },
      ];
    }

    const { rows, count } = await this.productRepository.findAndCountAll({
      where,
      limit: limitNum,
      offset,
      order: [['title', 'ASC']],
    });

    return {
      products: rows,
      pagination: {
        total: count,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(count / limitNum),
      },
    };
  }

  async findById(id) {
    return this.productRepository.findByPk(id);
  }

  /**
   * Fetch products directly from the connected Shopify store and upsert into PostgreSQL
   */
  async syncFromShopify() {
    const store = await this.shopifyStoreRepository.findOne({
      where: { isActive: true },
      order: [['connectedAt', 'DESC']],
    });

    if (!store || !store.isActive) {
      throw new BadRequestException(
        'No active Shopify store connected. Please connect a store first.'
      );
    }

    const accessToken = store.accessToken;
    if (!accessToken) {
      throw new BadRequestException('Shopify store access token is missing or invalid.');
    }

    const shopifyProducts = await this.shopifyApiService.fetchProducts(
      store.shopDomain,
      accessToken,
      { limit: 250, fetchAll: true }
    );

    const stats = {
      totalFetched: shopifyProducts.length,
      created: 0,
      updated: 0,
    };

    await this.sequelize.transaction(async (t) => {
      for (const prod of shopifyProducts) {
        if (!prod.title) continue;

        let existingProduct = null;
        if (prod.id) {
          existingProduct = await this.productRepository.findOne({
            where: {
              shopifyProductId: {
                [Op.in]: [String(prod.id), `gid://shopify/Product/${prod.id}`],
              },
            },
            transaction: t,
          });
        }

        if (!existingProduct) {
          existingProduct = await this.productRepository.findOne({
            where: { title: prod.title },
            transaction: t,
          });
        }

        if (existingProduct) {
          await existingProduct.update(
            {
              shopifyProductId: String(prod.id),
              title: prod.title,
              sku: prod.sku || existingProduct.sku,
            },
            { transaction: t }
          );
          stats.updated++;
        } else {
          await this.productRepository.create(
            {
              shopifyProductId: String(prod.id),
              title: prod.title,
              sku: prod.sku || null,
            },
            { transaction: t }
          );
          stats.created++;
        }
      }
    });

    this.logger.log(
      `Product sync completed for ${store.shopDomain}: ${JSON.stringify(stats)}`
    );

    return {
      success: true,
      message: `Synchronized ${stats.totalFetched} products from ${store.shopDomain} (${stats.created} created, ${stats.updated} updated)`,
      stats,
    };
  }
}

module.exports = { ProductsService };
