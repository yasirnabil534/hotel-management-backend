import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Inject,
  Logger,
  Res,
  UseGuards,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
} from '@nestjs/swagger';
import { FastifyReply, FastifyRequest } from 'fastify';
import { ICategoryService } from './category.interface';
import { CreateCategoryDto, UpdateCategoryDto } from './category.dto';
import { Category } from './category.entity';
import { GuestOrJwtGuard } from '../room-sessions/guest-access';
import { MenuMigration } from './menu-migration';
import { CatalogGuard } from '../common/catalog.guard';
import { ObjectIdPipe } from '../utils/object-id.pipe';

@ApiTags('Categories')
@UseGuards(GuestOrJwtGuard, CatalogGuard)
@Controller('/categories')
export class CategoryController {
  private readonly logger = new Logger(CategoryController.name);

  constructor(
    private readonly migration: MenuMigration,
    @Inject('ICategoryService')
    private readonly categoryService: ICategoryService,
  ) {}

  @Post('menu/:serviceId/preview')
  preview(@Param('serviceId') id: string) {
    return this.migration.preview(id);
  }

  @ApiBody({
    schema: {
      type: 'object',
      required: ['revision'],
      properties: {
        revision: {
          type: 'string',
          description: 'Revision returned by preview',
        },
      },
    },
  })
  @Post('menu/:serviceId/enable')
  enable(@Param('serviceId') id: string, @Body('revision') revision: string) {
    return this.migration.enable(id, revision);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new category' })
  @ApiResponse({
    status: 201,
    description: 'The category has been successfully created.',
    type: Category,
  })
  async create(
    @Body() createCategoryDto: CreateCategoryDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const category = await this.categoryService.create(createCategoryDto);
      reply.code(201).send({
        statusCode: 201,
        statusMessage: 'Success',
        data: category,
      });
    } catch (error) {
      this.logger.error(
        `Error creating category: ${error.message}`,
        error.stack,
      );
      reply.code(error?.status || 500).send({
        statusCode: error?.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Get()
  @ApiQuery({ name: 'kind', required: false, enum: ['MAIN', 'SUB'] })
  @ApiOperation({
    summary: 'Get all categories',
    description: 'Filterable by: hotelId, search',
  })
  @ApiQuery({
    name: 'hotelId',
    required: false,
    type: String,
    description: 'Filter by hotel ID',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Page number for pagination',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of items per page',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Search term for filtering categories',
  })
  @ApiQuery({
    name: 'sortBy',
    required: false,
    type: String,
    description: 'Field to sort by',
  })
  @ApiQuery({
    name: 'sortOrder',
    required: false,
    enum: ['asc', 'desc'],
    description: 'Sort order (ascending or descending)',
  })
  @ApiResponse({
    status: 200,
    description: 'Return all categories.',
    type: [Category],
  })
  @ApiQuery({ name: 'serviceId', required: false, type: String })
  async findAll(
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const categories = await this.categoryService.findAll(req.query);
      reply.send({
        statusCode: 200,
        statusMessage: 'Success',
        data: categories,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching all categories: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Get('/:id')
  @ApiOperation({ summary: 'Get a category by id' })
  @ApiResponse({
    status: 200,
    description: 'Return the category.',
    type: Category,
  })
  @ApiResponse({ status: 404, description: 'Category not found.' })
  async findOne(
    @Param('id', ObjectIdPipe) id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const category = await this.categoryService.findOne(id);
      reply.send({
        statusCode: 200,
        statusMessage: 'Success',
        data: category,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching category with id ${id}: ${error.message}`,
        error.stack,
      );
      reply.code(404).send({
        statusCode: 404,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Get('/hotel/:hotelId')
  @ApiOperation({ summary: 'Get all categories by hotel id' })
  @ApiResponse({
    status: 200,
    description: 'Return all categories for the hotel.',
    type: [Category],
  })
  async findByHotel(
    @Param('hotelId') hotelId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const categories = await this.categoryService.findByHotel(hotelId);
      reply.send({
        statusCode: 200,
        statusMessage: 'Success',
        data: categories,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching categories for hotel ${hotelId}: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Get('/service/:serviceId')
  @ApiOperation({ summary: 'Get all categories by service id' })
  @ApiResponse({
    status: 200,
    description: 'Return all categories for the service.',
    type: [Category],
  })
  async findByService(
    @Param('serviceId') serviceId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const categories = await this.categoryService.findByService(serviceId);
      reply.send({
        statusCode: 200,
        statusMessage: 'Success',
        data: categories,
      });
    } catch (error) {
      this.logger.error(
        `Error fetching categories for service ${serviceId}: ${error.message}`,
        error.stack,
      );
      reply.code(error.status || 500).send({
        statusCode: error.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Patch('/:id')
  @ApiOperation({ summary: 'Update a category' })
  @ApiResponse({
    status: 200,
    description: 'The category has been successfully updated.',
    type: Category,
  })
  @ApiResponse({ status: 404, description: 'Category not found.' })
  async update(
    @Param('id', ObjectIdPipe) id: string,
    @Body() updateCategoryDto: UpdateCategoryDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      const category = await this.categoryService.update(id, updateCategoryDto);
      reply.send({
        statusCode: 200,
        statusMessage: 'Success',
        data: category,
      });
    } catch (error) {
      this.logger.error(
        `Error updating category with id ${id}: ${error.message}`,
        error.stack,
      );
      reply.code(error?.status || 500).send({
        statusCode: error?.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }

  @Delete('/:id')
  @ApiOperation({ summary: 'Delete a category' })
  @ApiResponse({
    status: 200,
    description: 'The category has been successfully deleted.',
  })
  @ApiResponse({ status: 404, description: 'Category not found.' })
  async remove(
    @Param('id', ObjectIdPipe) id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    try {
      await this.categoryService.remove(id);
      reply.code(200).send({
        statusCode: 200,
        statusMessage: 'Success',
        data: 'Category deleted successfully',
      });
    } catch (error) {
      this.logger.error(
        `Error deleting category with id ${id}: ${error.message}`,
        error.stack,
      );
      reply.code(error?.status || 500).send({
        statusCode: error?.status || 500,
        statusMessage: 'Failed',
        error: error.message,
      });
    }
  }
}
